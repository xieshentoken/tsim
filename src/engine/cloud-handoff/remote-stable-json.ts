/** Frozen manifests contain fixed ASCII dictionary keys and JS-formatted finite numbers. */
export const remoteStableJson = String.raw`
from decimal import Decimal

def stable_input_json(value):
    if isinstance(value, dict):
        return '{' + ','.join(stable_input_json(k) + ':' + stable_input_json(value[k]) for k in sorted(value)) + '}'
    if isinstance(value, list):
        return '[' + ','.join(stable_input_json(item) for item in value) + ']'
    if type(value) is float:
        if not value:
            return '0'
        spelling = repr(value)
        if 1e-6 <= abs(value) < 1e21:
            fixed = format(Decimal(spelling), 'f')
            return fixed.rstrip('0').rstrip('.') if '.' in fixed else fixed
        mantissa, exponent = spelling.split('e')
        return mantissa + 'e' + format(int(exponent), '+d')
    return json.dumps(value, ensure_ascii=False, separators=(',', ':'), allow_nan=False)
`;
