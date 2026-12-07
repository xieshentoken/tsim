"""Verify OCC volume lineage and count the shared CAD surfaces that were meshed."""
from dataclasses import dataclass
import math

from mesh_partition_diagnostics import PartitionDiagnostics, RELATED_LIMIT, label, source_reference


# OCC integrates masses numerically. Allow a small relative integration error
# and check every source separately so a small missing solid cannot hide in a large assembly.
PARTITION_RELATIVE_VOLUME_TOLERANCE = 1e-5


@dataclass(frozen=True)
class VolumeSource:
    name: str
    region: str
    volume: float
    enclosure: bool = False
    index: int | None = None


def _valid_mass(value):
    return math.isfinite(value) and value > 0


def _mm3(value, scale):
    value *= scale
    return value if math.isfinite(value) else None


def _record_invalid_source(report, source, volume_to_mm3, ordinal=None):
    report.issue("source-invalid-volume",
                 f"Mesh partition: source {source.name!r} in region {source.region!r} "
                 f"has invalid volume {source.volume * volume_to_mm3:g} mm³.",
                 sourceVolumeMm3=_mm3(source.volume, volume_to_mm3), **source_reference(source, ordinal))


def volume_source(model, tag, name, region, *, enclosure=False, volume_to_mm3=1e9, index=None):
    volume = model.occ.getMass(3, tag)
    source = VolumeSource(name, region, volume, enclosure, index)
    if not _valid_mass(volume):
        report = PartitionDiagnostics("source-volume")
        _record_invalid_source(report, source, volume_to_mm3)
        report.skip("fragment-lineage", "invalid-source-volume")
        report.require_no_issues()
    return source


def volume_sources(model, inputs, *, volume_to_mm3=1e9):
    """Measure all imported sources before any OCC volume fragment operation."""
    report = PartitionDiagnostics("source-volume", source_count=len(inputs))
    sources = []
    for ordinal, (tag, name, region, index) in enumerate(inputs):
        source = VolumeSource(name, region, model.occ.getMass(3, tag), index=index)
        sources.append(source)
        if not _valid_mass(source.volume):
            _record_invalid_source(report, source, volume_to_mm3, ordinal)
    if report.counts:
        report.skip("fragment-lineage", "invalid-source-volume")
        report.require_no_issues()
    return sources


def assign_volume_fragments(model, sources, mapping, *, volume_to_mm3=1e9, measured_masses=None):
    """Validate independent checks on the existing native partition, then resolve ownership."""
    report = PartitionDiagnostics("fragment-lineage", source_count=len(sources),
                                  volume_measurement="occt-adaptive-surface-integration-eps-1e-8" if measured_masses is not None else "occ-default-integration")
    if len(mapping) != len(sources):
        report.issue("mapping-incomplete", "Mesh partition: OCC returned an incomplete source-to-fragment mapping.",
                     mappedSourceCount=len(mapping))
        report.skip("source-volume-changed", "mapping-incomplete", count=len(sources))
        report.skip("fragment-ownership", "mapping-incomplete")
        report.skip("region-representation", "mapping-incomplete")
        report.require_no_issues()

    all_volumes = {tag for _, tag in model.getEntities(3)}
    report.fragment_count = len(all_volumes)
    masses = {}
    owners = {}
    incomplete_sources = []
    source_volumes = []
    for ordinal, (source, entities) in enumerate(zip(sources, mapping)):
        reference = source_reference(source, ordinal)
        fragments = {tag for dim, tag in entities if dim == 3}
        existing = sorted(fragments & all_volumes)
        missing = sorted(fragments - all_volumes)
        complete = bool(fragments) and not missing
        if not complete:
            report.issue("source-lost", f"Mesh partition lost source {source.name!r} in region {source.region!r}.",
                         missingFragmentCount=len(missing), missingFragmentTags=missing[:RELATED_LIMIT],
                         survivingFragmentCount=len(existing), **reference)
            incomplete_sources.append(source)
            report.skip("source-volume-changed", "source-lineage-incomplete", **reference)

        invalid = []
        for tag in existing:
            if tag not in masses:
                masses[tag] = measured_masses[tag] if measured_masses is not None else model.occ.getMass(3, tag)
                if not _valid_mass(masses[tag]):
                    report.issue("fragment-invalid-volume",
                                 f"Mesh partition: fragment {tag} of {source.name!r} has invalid volume {masses[tag] * volume_to_mm3:g} mm³.",
                                 fragmentTag=tag, fragmentVolumeMm3=_mm3(masses[tag], volume_to_mm3), **reference)
            owners.setdefault(tag, []).append((ordinal, source))
            if not _valid_mass(masses[tag]):
                invalid.append(tag)
        if complete and invalid:
            report.skip("source-volume-changed", "invalid-fragment-volume",
                        fragmentTags=invalid[:RELATED_LIMIT], fragmentCount=len(invalid), **reference)
        elif complete:
            source_volumes.append((ordinal, source, existing))

    unmapped = sorted(all_volumes - owners.keys())
    for tag in unmapped:
        if incomplete_sources:
            report.skip("fragment-ownership", "source-lineage-incomplete", fragmentTag=tag)
        else:
            report.issue("unowned-fragment",
                         f"Mesh partition produced {len(unmapped)} volumes without a source, including fragment {unmapped[0]}.",
                         fragmentTag=tag)
    region_of = {}
    unresolved_regions = {source.region for source in incomplete_sources}
    incomplete_explicit = {source.region for source in incomplete_sources if not source.enclosure}
    incomplete_enclosures = {source.region for source in incomplete_sources if source.enclosure}
    for tag, origins in owners.items():
        # An enclosure fills the remaining space. Explicit source regions have equal priority.
        explicit = [(ordinal, source) for ordinal, source in origins if not source.enclosure]
        eligible = explicit or origins
        regions = sorted({source.region for _, source in eligible})
        possible_regions = incomplete_explicit if explicit else incomplete_explicit | incomplete_enclosures
        uncertain = (not explicit and incomplete_explicit and len(regions) != 1) or (
            len(regions) == 1 and possible_regions.difference(regions)
        )
        if uncertain:
            report.skip("fragment-ownership", "source-lineage-incomplete", fragmentTag=tag)
            unresolved_regions.update(regions)
        elif len(regions) != 1:
            names = ", ".join(f"{source.name!r} ({source.region})" for _, source in eligible[:RELATED_LIMIT])
            report.issue("ambiguous-ownership",
                         f"Mesh partition has ambiguous ownership for fragment {tag} ({masses[tag] * volume_to_mm3:.9g} mm³): {names}.",
                         fragmentTag=tag, fragmentVolumeMm3=_mm3(masses[tag], volume_to_mm3),
                         ownerCount=len(eligible), ownerRegionCount=len(regions),
                         ownerRegions=[label(region) for region in regions[:RELATED_LIMIT]],
                         owners=[source_reference(source, ordinal) for ordinal, source in eligible[:RELATED_LIMIT]])
            unresolved_regions.update(regions)
        else:
            region_of[tag] = regions[0]

    for ordinal, source, tags in source_volumes:
        reference = source_reference(source, ordinal)
        if not _valid_mass(source.volume):
            _record_invalid_source(report, source, volume_to_mm3, ordinal)
            report.skip("source-volume-changed", "invalid-source-volume", **reference)
            continue
        partition_volume = math.fsum(masses[tag] for tag in tags)
        difference = abs(partition_volume - source.volume)
        if difference > source.volume * PARTITION_RELATIVE_VOLUME_TOLERANCE:
            report.issue("source-volume-changed",
                         f"Mesh partition changed the volume of {source.name!r} in region {source.region!r}: "
                         f"{source.volume * volume_to_mm3:.9g} → {partition_volume * volume_to_mm3:.9g} mm³.",
                         sourceVolumeMm3=_mm3(source.volume, volume_to_mm3),
                         partitionVolumeMm3=_mm3(partition_volume, volume_to_mm3),
                         relativeDifference=_mm3(difference / source.volume, 1),
                         relativeTolerance=PARTITION_RELATIVE_VOLUME_TOLERANCE,
                         fragmentTags=tags[:RELATED_LIMIT], fragmentCount=len(tags), **reference)

    missing = sorted({source.region for source in sources} - set(region_of.values()))
    for region in missing:
        if region in unresolved_regions:
            report.skip("region-representation", "fragment-ownership-unresolved", region=label(region))
        else:
            report.issue("region-unrepresented", f"Mesh partition left no volume for region(s) {', '.join(missing)}.",
                         region=label(region))
    report.require_no_issues()
    return region_of


def require_regions(actual, expected):
    missing = sorted(set(expected) - set(actual))
    if missing:
        raise ValueError(f"Mesh partition left no volume for region(s) {', '.join(missing)}.")


def count_interface_triangles(model, surfaces_by_pair):
    """Each selected OCC surface is shared by both volumes; record its exported face count."""
    counts = []
    for pair, surfaces in sorted(surfaces_by_pair.items()):
        total = 0
        for surface in surfaces:
            types, tags, _ = model.mesh.getElements(2, surface)
            if len(types) != 1 or types[0] != 2 or not len(tags[0]):
                raise ValueError(f"Mesh interface {pair[0]!r} ↔ {pair[1]!r}: surface {surface} has no triangular mesh.")
            total += len(tags[0])
        counts.append({"regions": list(pair), "faces": total})
    return counts
