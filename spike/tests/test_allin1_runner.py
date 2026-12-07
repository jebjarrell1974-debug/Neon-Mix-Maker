"""NEON's PyTorch stand-in for NATTEN's neighbourhood attention (allin1_runner.py),
checked against index rules transcribed from NATTEN's own CPU kernels. Runs
where PyTorch is installed (the ai extra)."""

import sys

import pytest

torch = pytest.importorskip("torch")

from neonmix.gui import allin1_runner as R  # noqa: E402


def win_start(i, L, K, n, D):  # NATTEN get_window_start
    if D <= 1:
        return max(i - n, 0) + (i + n >= L) * (L - i - n - 1)
    if i - n * D < 0:
        return i % D
    if i + n * D >= L:
        imodd, a = i % D, (L // D) * D
        b = L - a
        return L - b + imodd - 2 * n * D if imodd < b else a + imodd - K * D
    return i - n * D


def pb_start(i, L, K, n, D):  # NATTEN get_pb_start
    if D <= 1:
        return n + (i < n) * (n - i) + (i + n >= L) * (L - i - 1 - n)
    if i - n * D < 0:
        return K - 1 - (i // D)
    if i + n * D >= L:
        return (L - i - 1) // D
    return n


@pytest.mark.parametrize("L,K,D", [(20, 5, 1), (23, 5, 2), (37, 7, 4), (9, 3, 3), (40, 5, 8)])
def test_1d_matches_natten(L, K, D):
    torch.manual_seed(L)
    q, k, v = (torch.randn(2, 3, L, 4) for _ in range(3))
    rpb = torch.randn(3, 2 * K - 1)
    a = R.natten1dqkrpb(q, k, rpb, K, D)
    p = a.softmax(-1)
    av = R.natten1dav(p, v, K, D)
    n = K // 2
    for i in range(L):
        s, b = win_start(i, L, K, n, D), pb_start(i, L, K, n, D)
        want = torch.zeros(2, 3, 4)
        for t in range(K):
            assert torch.allclose(a[:, :, i, t], (q[:, :, i] * k[:, :, s + t * D]).sum(-1) + rpb[:, b + t], atol=1e-5)
            want += p[:, :, i, t, None] * v[:, :, s + t * D]
        assert torch.allclose(av[:, :, i], want, atol=1e-5)


def test_2d_matches_natten():
    H, W, K, D = 6, 11, 3, 2
    n = K // 2
    q, k, v = (torch.randn(1, 2, H, W, 4) for _ in range(3))
    rpb = torch.randn(2, 2 * K - 1, 2 * K - 1)
    a = R.natten2dqkrpb(q, k, rpb, K, D)
    p = a.softmax(-1)
    o = R.natten2dav(p, v, K, D)
    for i in range(H):
        for j in range(W):
            si, pi, sj, pj = win_start(i, H, K, n, D), pb_start(i, H, K, n, D), win_start(j, W, K, n, D), pb_start(j, W, K, n, D)
            want = torch.zeros(1, 2, 4)
            for ti in range(K):
                for tj in range(K):
                    kk = k[:, :, si + ti * D, sj + tj * D]
                    assert torch.allclose(a[:, :, i, j, ti * K + tj], (q[:, :, i, j] * kk).sum(-1) + rpb[:, pi + ti, pj + tj], atol=1e-5)
                    want += p[:, :, i, j, ti * K + tj, None] * v[:, :, si + ti * D, sj + tj * D]
            assert torch.allclose(o[:, :, i, j], want, atol=1e-5)


def test_fallback_is_installed_only_without_natten(monkeypatch):
    monkeypatch.delitem(sys.modules, "natten", raising=False)
    monkeypatch.delitem(sys.modules, "natten.functional", raising=False)
    try:
        import natten.functional  # noqa: F401
        pytest.skip("real NATTEN installed")
    except ImportError:
        pass
    assert R.install_fallback() is True
    from natten.functional import natten1dav
    assert natten1dav is R.natten1dav


def test_options_are_read_for_stem_reuse():
    args = ["-o", "/w", "--demix-dir", "/w/demix", "--spec-dir=/w/spec", "/m/t.mp3"]
    assert R._opt(args, "--demix-dir") == "/w/demix" and R._opt(args, "--spec-dir") == "/w/spec"
    assert R._opt(args, "--nope") is None
