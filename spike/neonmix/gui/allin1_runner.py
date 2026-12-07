"""Run the All-In-One structure analyser (allin1) for structure_ai.py.

All-In-One's model uses neighbourhood attention from the NATTEN library
(natten1dqkrpb, natten1dav, natten2dqkrpb, natten2dav, the 0.14-0.17 API).
NATTEN has to be compiled against the exact PyTorch build and no longer ships
that API, so on a current Python it usually can't be installed. If NATTEN
isn't there, this runner provides those four functions in plain PyTorch
(same maths: each query attends to a kernel_size window of keys, spaced by
the dilation, shifted inward at the edges, plus a learned bias per relative
position), then hands over to allin1's own command line.

    python -m neonmix.gui.allin1_runner -o OUT --demix-dir D --spec-dir S TRACK

It's slower than NATTEN's kernels, but it only runs in the background.
"""

from __future__ import annotations

import sys
import types


def _axis(length: int, kernel: int, dilation: int):
    """For one axis: each position's kernel neighbours, and each neighbour's
    index into the relative-position bias (0 .. 2*kernel-2)."""
    import torch

    if length < kernel * dilation:
        raise ValueError(f"neighbourhood attention needs length >= kernel*dilation ({length} < {kernel}*{dilation})")
    half = kernel // 2
    pos = torch.arange(length)
    group = pos % dilation  # positions are attended within their dilation group
    a = pos // dilation  # index inside the group
    glen = (length - group + dilation - 1) // dilation  # the group's length
    start = torch.clamp(a - half, min=0)
    start = torch.where(a + half >= glen, glen - kernel, start)  # shifted inward at the end
    t = torch.arange(kernel)
    nb = start[:, None] + t[None, :]  # neighbours, in group units
    keys = group[:, None] + dilation * nb
    bias = nb - a[:, None] + kernel - 1
    return keys, bias


def natten1dqkrpb(query, key, rpb, kernel_size, dilation):
    """query, key: (B, heads, L, d); rpb: (heads, 2K-1) -> (B, heads, L, K)."""
    keys, bias = _axis(query.shape[2], kernel_size, dilation)
    keys, bias = keys.to(query.device), bias.to(query.device)
    k = key[:, :, keys]  # (B, h, L, K, d)
    attn = (query.unsqueeze(3) * k).sum(-1)
    if rpb is not None:
        attn = attn + rpb[:, bias].unsqueeze(0)
    return attn


def natten1dav(attn, value, kernel_size, dilation):
    """attn: (B, heads, L, K); value: (B, heads, L, d) -> (B, heads, L, d)."""
    keys, _ = _axis(value.shape[2], kernel_size, dilation)
    v = value[:, :, keys.to(value.device)]  # (B, h, L, K, d)
    return (attn.unsqueeze(-1) * v).sum(3)


def _gather2d(x, kh, kw):
    # x: (B, h, H, W, d) -> (B, h, H, W, K*K, d), neighbours in row-major order
    g = x[:, :, kh[:, :, None, None], kw[None, None, :, :]]  # (B, h, H, Kh, W, Kw, d)
    g = g.permute(0, 1, 2, 4, 3, 5, 6)
    B, h, H, W, K1, K2, d = g.shape
    return g.reshape(B, h, H, W, K1 * K2, d)


def natten2dqkrpb(query, key, rpb, kernel_size, dilation):
    """query, key: (B, heads, H, W, d); rpb: (heads, 2K-1, 2K-1) -> (B, heads, H, W, K*K)."""
    kh, bh = _axis(query.shape[2], kernel_size, dilation)
    kw, bw = _axis(query.shape[3], kernel_size, dilation)
    dev = query.device
    k = _gather2d(key, kh.to(dev), kw.to(dev))
    attn = (query.unsqueeze(4) * k).sum(-1)
    if rpb is not None:
        b = rpb[:, bh.to(dev)[:, :, None, None], bw.to(dev)[None, None, :, :]]  # (h, H, Kh, W, Kw)
        b = b.permute(0, 1, 3, 2, 4).reshape(rpb.shape[0], query.shape[2], query.shape[3], -1)
        attn = attn + b.unsqueeze(0)
    return attn


def natten2dav(attn, value, kernel_size, dilation):
    """attn: (B, heads, H, W, K*K); value: (B, heads, H, W, d) -> (B, heads, H, W, d)."""
    kh, _ = _axis(value.shape[2], kernel_size, dilation)
    kw, _ = _axis(value.shape[3], kernel_size, dilation)
    v = _gather2d(value, kh.to(value.device), kw.to(value.device))
    return (attn.unsqueeze(-1) * v).sum(4)


def install_fallback() -> bool:
    """Make `from natten.functional import ...` work. True if the fallback is used."""
    try:
        from natten.functional import natten1dav as _  # noqa: F401
        return False
    except Exception:  # not installed, or a NATTEN without the old API
        pass
    pkg = types.ModuleType("natten")
    fn = types.ModuleType("natten.functional")
    fn.natten1dqkrpb, fn.natten1dav, fn.natten2dqkrpb, fn.natten2dav = natten1dqkrpb, natten1dav, natten2dqkrpb, natten2dav
    pkg.functional = fn
    sys.modules["natten"], sys.modules["natten.functional"] = pkg, fn
    return True


def reuse_stems(track: str, demix_dir: str) -> bool:
    """If NEON already separated this track's stems (stems.py, the same
    htdemucs model), lay them out where allin1 looks for them, so the track
    isn't separated a second time. True if they were reused."""
    from pathlib import Path

    from .stems import stem_files

    found = stem_files(track)
    if not found:
        return False
    out = Path(demix_dir) / "htdemucs" / Path(track).stem
    if all((out / f"{s}.wav").is_file() for s in found):
        return True
    try:
        import soundfile as sf

        out.mkdir(parents=True, exist_ok=True)
        for name, src in found.items():
            data, sr = sf.read(str(src), always_2d=True)
            sf.write(str(out / f"{name}.wav"), data, sr, subtype="PCM_16")
        return True
    except Exception as e:  # allin1 then separates the track itself
        print(f"=> couldn't reuse NEON's stems ({e}); separating again", file=sys.stderr)
        return False


def _opt(args: list[str], name: str) -> str | None:
    for i, a in enumerate(args):
        if a == name and i + 1 < len(args):
            return args[i + 1]
        if a.startswith(name + "="):
            return a.split("=", 1)[1]
    return None


def main(argv: list[str] | None = None) -> None:
    args = list(sys.argv[1:] if argv is None else argv)
    if install_fallback():
        print("=> NATTEN isn't installed: using NEON's PyTorch neighbourhood attention", file=sys.stderr)
    demix = _opt(args, "--demix-dir") or _opt(args, "-d")
    if demix and args and not args[-1].startswith("-"):
        if reuse_stems(args[-1], demix):
            print("=> reusing NEON's stems for this track", file=sys.stderr)
    from allin1.cli import main as allin1_main

    sys.argv = ["allin1", *args]
    allin1_main()


if __name__ == "__main__":
    main()
