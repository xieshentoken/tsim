/** A zero exit status alone is insufficient for OpenCFD checkMesh. */
export const remoteStrictMesh = String.raw`
def strict_mesh_checks(log, regions):
    if log.stat().st_size > 8 * 1024 * 1024:
        raise RuntimeError('Strict checkMesh output exceeds the evidence limit')
    text = log.read_text(encoding='utf-8', errors='strict')
    lines = [line.strip() for line in text.splitlines() if line.strip()]
    expected = {region['name']: region['cells'] for region in regions}
    declared = re.findall(r'^Using all regions:\s*\(([^)]*)\)\s*$', text, re.M)
    sections = re.split(r'^Mesh stats\s+(\S+)\s*$', text, flags=re.M)
    if (len(expected) != len(regions) or len(declared) != 1 or sorted(declared[0].split()) != sorted(expected)
            or len(sections) != 1 + 2 * len(expected) or sorted(sections[1::2]) != sorted(expected)
            or not lines or lines[-1] != 'End' or lines.count('End') != 1
            or 'Enabling all (cell, face, edge, point) topology checks.' not in sections[0]
            or 'Enabling all geometry checks.' not in sections[0]
            or re.search(r'Failed\s+\d+\s+mesh checks?|FOAM\s+(?:FATAL(?:\s+IO)?\s+)?ERROR|\*\*\*', text, re.I)):
        raise RuntimeError('Incomplete or failed strict target mesh validation')
    evidence = {}
    for index in range(1, len(sections), 2):
        name, section = sections[index:index + 2]
        counts = re.findall(r'^\s*cells:\s*(\d+)\s*$', section, re.M)
        body = [line.strip() for line in section.splitlines() if line.strip() and line.strip() != 'End']
        topology = body.index('Checking topology...') if 'Checking topology...' in body else -1
        geometry = body.index('Checking geometry...') if 'Checking geometry...' in body else -1
        extended_topology = body.index('Topological cell zip-up check OK.') if 'Topological cell zip-up check OK.' in body else -1
        extended_geometry = next((i for i, line in enumerate(body) if re.match(r'Cell determinant \(wellposedness\)\s*:', line)), -1)
        if (counts != [str(expected[name])] or not body or body[-1] != 'Mesh OK.' or body.count('Mesh OK.') != 1
                or not 0 <= topology < extended_topology < geometry < extended_geometry):
            raise RuntimeError('Strict target mesh checks or cell counts differ for region ' + name)
        evidence[name] = {'name': name, 'status': 'passed', 'cells': int(counts[0]), 'findings': []}
    return {'mode': 'strict', 'passed': True, 'exitCode': 0, 'regions': [evidence[row['name']] for row in regions], 'problems': []}
`;
