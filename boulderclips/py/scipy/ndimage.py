"""Tiny replacement for scipy.ndimage.median_filter, 1-D, mode='nearest' (the only use in detect.py)."""
import numpy as np


def median_filter(x, size=3, mode="nearest"):
    x = np.asarray(x)
    if x.ndim != 1 or mode != "nearest":
        raise NotImplementedError("only 1-D, mode='nearest'")
    h = size // 2
    p = np.concatenate([np.repeat(x[:1], h), x, np.repeat(x[-1:], size - 1 - h)])
    w = np.lib.stride_tricks.sliding_window_view(p, size)
    return np.median(w, axis=1).astype(x.dtype)
