"""Scalar operator contracts used by generated model code."""


def clip(value, lower, upper):
    return min(max(value, lower), upper)


def where(condition, when_true, when_false):
    return when_true if condition else when_false


def checked_lag(lag, lower, upper):
    if not lower <= lag <= upper:
        raise ValueError(f"state history lag {lag} is outside the declared range [{lower}, {upper}]")
    return lag
