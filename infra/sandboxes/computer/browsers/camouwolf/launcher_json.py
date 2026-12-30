"""The JSON interface used by the pinned Camouwolf and fpgen launch libraries."""

import json

JSONDecodeError = json.JSONDecodeError
JSONEncodeError = TypeError
OPT_INDENT_2 = 2
loads = json.loads


def dumps(value, *, option=None):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), indent=option).encode()
