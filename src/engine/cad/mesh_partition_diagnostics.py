"""Bounded evidence for a rejected OCC source-to-fragment partition."""
from collections import Counter


SAMPLE_LIMIT = 64
RELATED_LIMIT = 8


def label(value):
    return value if len(value) <= 256 else value[:255] + "…"


def source_reference(source, ordinal):
    reference = {"sourceName": label(source.name), "region": label(source.region)}
    if ordinal is not None:
        reference["sourceOrdinal"] = ordinal
    if source.index is not None:
        reference["sourceIndex"] = source.index
    return reference


class MeshPartitionError(ValueError):
    def __init__(self, message, report):
        super().__init__(message)
        self.geometry_details = {"meshPartition": report}


class PartitionDiagnostics:
    def __init__(self, stage, source_count=None, fragment_count=None, volume_measurement="occ-default-integration"):
        self.stage = stage
        self.source_count = source_count
        self.fragment_count = fragment_count
        self.primary_message = None
        self.volume_measurement = volume_measurement
        self.counts = Counter()
        self.issues = []
        self.unmeasured = {}

    def issue(self, kind, message, **details):
        if self.primary_message is None:
            self.primary_message = message
        self.counts[kind] += 1
        if len(self.issues) < SAMPLE_LIMIT:
            self.issues.append({"kind": kind, **details})

    def skip(self, check, reason, *, count=1, **sample):
        key = (check, reason)
        entry = self.unmeasured.setdefault(key, {"check": check, "reason": reason, "count": 0, "samples": []})
        entry["count"] += count
        if sample and len(entry["samples"]) < RELATED_LIMIT:
            entry["samples"].append(sample)

    def require_no_issues(self):
        if self.primary_message is None:
            return
        issue_count = sum(self.counts.values())
        skipped = [
            {**entry, "omittedSampleCount": entry["count"] - len(entry["samples"])}
            for entry in self.unmeasured.values()
        ]
        raise MeshPartitionError(self.primary_message, {
            "schemaVersion": 1,
            "method": "occt-volume-fragment-lineage",
            "volumeMeasurement": self.volume_measurement,
            "stage": self.stage,
            "sourceCount": self.source_count,
            "fragmentCount": self.fragment_count,
            "primaryMessage": label(self.primary_message),
            "issueCount": issue_count,
            "omittedIssueCount": issue_count - len(self.issues),
            "categoryCounts": dict(self.counts),
            "issues": self.issues,
            "unmeasured": skipped,
        })
