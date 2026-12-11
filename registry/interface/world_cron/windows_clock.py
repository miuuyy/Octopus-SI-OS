import ctypes
import json
import ntpath
import os
import re
import sys
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError


class DynamicTimeZoneInformation(ctypes.Structure):
    _fields_ = [
        ("Bias", ctypes.c_int32),
        ("StandardName", ctypes.c_wchar * 32),
        ("StandardDate", ctypes.c_uint16 * 8),
        ("StandardBias", ctypes.c_int32),
        ("DaylightName", ctypes.c_wchar * 32),
        ("DaylightDate", ctypes.c_uint16 * 8),
        ("DaylightBias", ctypes.c_int32),
        ("TimeZoneKeyName", ctypes.c_wchar * 128),
        ("DynamicDaylightTimeDisabled", ctypes.c_ubyte),
    ]


def local_timezone():
    query = ctypes.WinDLL("kernel32", use_last_error=True).GetDynamicTimeZoneInformation
    query.argtypes = [ctypes.POINTER(DynamicTimeZoneInformation)]
    query.restype = ctypes.c_uint32
    info = DynamicTimeZoneInformation()
    if query(ctypes.byref(info)) == 0xFFFFFFFF:
        raise ctypes.WinError(ctypes.get_last_error())
    if info.DynamicDaylightTimeDisabled:
        return timezone(timedelta(minutes=-info.Bias - info.StandardBias))
    with open(os.path.join(os.path.dirname(sys.executable), "windows-zones.json"), encoding="utf-8") as handle:
        zones = json.load(handle)
    name = info.TimeZoneKeyName
    if name not in zones:
        raise ZoneInfoNotFoundError(f"Unknown Windows time zone {name!r}")
    return named_timezone(zones[name])


def named_timezone(name):
    parts = name.split("/")
    if any(not re.fullmatch(r"[A-Za-z0-9_+-]+", part) or ntpath.isreserved(part) for part in parts):
        raise ZoneInfoNotFoundError(name)
    path = os.path.join(os.path.dirname(sys.executable), "tzdata", "zoneinfo", *parts)
    try:
        with open(path, "rb") as handle:
            return ZoneInfo.from_file(handle, key=name)
    except (OSError, ValueError) as error:
        raise ZoneInfoNotFoundError(name) from error


def resolve_timezone(name):
    return local_timezone() if name == "local" else named_timezone(name)


if __name__ == "__main__":
    local = resolve_timezone("local")
    current = datetime.now(timezone.utc)
    if current.astimezone(local).utcoffset() != current.astimezone().utcoffset():
        raise RuntimeError("Packaged time zone data disagrees with the Windows clock")
    zone = resolve_timezone("America/New_York")
    offsets = [datetime(2026, month, 1, tzinfo=zone).utcoffset() for month in (1, 7)]
    if offsets != [timedelta(hours=-5), timedelta(hours=-4)]:
        raise RuntimeError("Packaged time zone data has invalid seasonal offsets")
