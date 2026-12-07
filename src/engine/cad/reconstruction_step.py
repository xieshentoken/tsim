"""Surgical exchange of independently owned AP214 solid boundaries."""

from array import array
from contextlib import ExitStack
from dataclasses import dataclass
from hashlib import sha256
import mmap
import re


_RECORD = re.compile(rb"(?m)^#([1-9][0-9]{0,7})[ \t]*=[ \t]*")
_HEADER = re.compile(rb"\AISO-10303-21;\s*HEADER;.*?ENDSEC;\s*DATA;\s*\Z", re.S)
_FOOTER = re.compile(rb"(?m)^ENDSEC;\s*END-ISO-10303-21;\s*\Z")
_KIND = re.compile(rb"([A-Z][A-Z0-9_]*)\s*\(")
_FIRST_STRING = re.compile(rb"[A-Z][A-Z0-9_]*\s*\(\s*'((?:[^']|'')*)'")
_LEXEME = re.compile(rb"'(?:[^']|'')*'|/\*.*?\*/|#([1-9][0-9]*)|[;']", re.S)
_REFERENCE = re.compile(rb"#([1-9][0-9]*)")
_SOLID_TYPES = (b"MANIFOLD_SOLID_BREP", b"BREP_WITH_VOIDS")
_MAX_ENTITY = 8_000_000
_COPY_CHUNK = 4 * 1024 * 1024


@dataclass(frozen=True)
class Product:
    root: int
    representation: int
    solid: int
    shell: int
    name: str


def references(body):
    """Reference matches exclude STEP quoted strings and comments."""
    return [token for token in _LEXEME.finditer(body) if token[1] is not None]


class StepProducts:
    """One DATA section in the line-oriented OCCT STEP exchange profile.

    Offsets are packed arrays so an assembly with millions of records needs
    tens of MiB for the index. Native STEP transfer independently verifies it.
    """

    def __init__(self, stream, stack: ExitStack, *, allow_placement_assemblies=False):
        self.data = stack.enter_context(mmap.mmap(stream.fileno(), 0, access=mmap.ACCESS_READ))
        self.start = array("I", [0])
        self.value = array("I", [0])
        self.end = array("I", [0])
        self.ids = array("I")
        roots, solids = [], []
        previous = None
        for match in _RECORD.finditer(self.data):
            entity = int(match[1])
            if entity > _MAX_ENTITY:
                raise ValueError("STEP entity numbering exceeds the native reconstruction limit.")
            if entity >= len(self.start):
                extra = array("I", [0]) * (entity + 1 - len(self.start))
                self.start.extend(extra)
                self.value.extend(extra)
                self.end.extend(extra)
            if self.value[entity]:
                raise ValueError(f"STEP declares #{entity} more than once.")
            if previous is None:
                self.header = self.data[:match.start()]
            else:
                self.end[previous] = match.start()
            self.start[entity], self.value[entity] = match.start(), match.end()
            self.ids.append(entity)
            previous = entity
            kind = self.kind(entity)
            if kind == b"SHAPE_DEFINITION_REPRESENTATION":
                roots.append(entity)
            elif kind in _SOLID_TYPES:
                solids.append(entity)
        if previous is None or not _HEADER.fullmatch(self.header) or b"AUTOMOTIVE_DESIGN" not in self.header:
            raise ValueError("Surgical reconstruction requires an AP214 STEP with one DATA section.")
        footer = _FOOTER.search(self.data, self.value[previous])
        if footer is None:
            raise ValueError("STEP DATA closing records are missing.")
        self.footer = self.end[previous] = footer.start()
        self.products = tuple(self.product(root) for root in roots
                              if not allow_placement_assemblies or not self._placement_assembly(root))
        if not self.products or set(solids) != {product.solid for product in self.products} or (
                len(solids) != len(self.products) or len(solids) != len({p.name for p in self.products})):
            raise ValueError("STEP reconstruction requires uniquely named, independent single-solid products.")

    def _placement_assembly(self, root):
        """Keep placement-only assembly representations outside the editable solid products."""
        _, representation = self.links(root, b"SHAPE_DEFINITION_REPRESENTATION")
        if self.kind(representation) != b"SHAPE_REPRESENTATION":
            return False
        links = self.links(representation)
        return (len(links) >= 3 and all(self.kind(item) == b"AXIS2_PLACEMENT_3D" for item in links[:-1])
                and re.search(rb"\bGEOMETRIC_REPRESENTATION_CONTEXT\s*\(", self.body(links[-1])) is not None)

    def kind(self, entity):
        match = _KIND.match(self.data, self.value[entity], self.value[entity] + 100)
        return match[1] if match else b""

    def body(self, entity, kind=None):
        if not 0 < entity < len(self.value) or not self.value[entity] or (kind and self.kind(entity) != kind):
            raise ValueError(f"Unexpected STEP dependency at #{entity}.")
        record = self.data[self.value[entity]:self.end[entity]].rstrip()
        if not record.endswith(b";") or len(record) > 1024 * 1024:
            raise ValueError(f"Unsupported STEP record layout at #{entity}.")
        return record

    def links(self, entity, kind=None):
        return [int(ref[1]) for ref in references(self.body(entity, kind))]

    def product(self, root):
        label, representation = self.links(root)
        definition, = self.links(label, b"PRODUCT_DEFINITION_SHAPE")
        formation, _ = self.links(definition, b"PRODUCT_DEFINITION")
        if self.kind(formation) not in (b"PRODUCT_DEFINITION_FORMATION",
                                        b"PRODUCT_DEFINITION_FORMATION_WITH_SPECIFIED_SOURCE"):
            raise ValueError(f"STEP product definition #{definition} has an unsupported formation.")
        product, = self.links(formation)
        name = _FIRST_STRING.match(self.body(product, b"PRODUCT"))
        _, solid, _ = self.links(representation, b"ADVANCED_BREP_SHAPE_REPRESENTATION")
        if self.kind(solid) not in _SOLID_TYPES or name is None or not name[1]:
            raise ValueError(f"STEP product #{product} is not an independently named solid.")
        shell = self.links(solid)[0]
        self.body(shell, b"CLOSED_SHELL")
        return Product(root, representation, solid, shell, name[1].replace(b"''", b"'").decode("ascii"))

    def closure(self, root):
        pending = [root]
        seen = set()
        while pending:
            item = pending.pop()
            if item not in seen:
                seen.add(item)
                pending.extend(self.links(item))
        return seen

    def assert_private(self, owners):
        """Every reference into a replaced shell graph must stay within its owner."""
        if not owners:
            raise ValueError("STEP replacement has no selected geometry.")
        # Most records have no links to selected IDs. Parsing only raw candidate
        # matches still excludes references embedded in quoted text/comments.
        for entity in self.ids:
            if entity in owners:
                continue
            body = self.data[self.value[entity]:self.end[entity]]
            if b"#" not in body or not any(int(ref[1]) in owners for ref in _REFERENCE.finditer(body)):
                continue
            if any(int(ref[1]) in owners and owners[int(ref[1])] != entity for ref in references(self.body(entity))):
                raise ValueError(f"STEP geometry #{entity} shares a reference into a selected boundary.")

    def protected_bytes(self, selected_roots):
        """Independently fingerprint the on-disk records outside selected shells."""
        selected = [product for product in self.products if product.root in selected_roots]
        if len(selected) != len(selected_roots):
            raise ValueError("STEP readback lost a selected product root.")
        omitted = []
        local_records = set()
        for product in selected:
            closure = self.closure(product.shell)
            if local_records.intersection(closure):
                raise ValueError("Selected STEP readback shares its local boundary graph.")
            local_records.update(closure)
            omitted.extend((self.start[i], self.end[i]) for i in closure)
            ref, = references(self.body(product.solid))
            if int(ref[1]) != product.shell:
                raise ValueError("STEP readback solid no longer identifies its selected shell.")
            a, b = ref.span()
            omitted.append((self.value[product.solid] + a, self.value[product.solid] + b))
        digest = sha256()
        cursor = 0
        for start, end in sorted(omitted) + [(len(self.data), len(self.data))]:
            if cursor > start:
                raise ValueError("Selected STEP readback record spans overlap.")
            for offset in range(cursor, start, _COPY_CHUNK):
                digest.update(self.data[offset:min(start, offset + _COPY_CHUNK)])
            cursor = end
        return digest.hexdigest(), len(self.ids) - len(local_records) - len(selected)

    def write(self, output, revisions):
        """Retain the product and representation records, change only selected shells."""
        owners, grafts = {}, {}
        next_id = len(self.value)
        for product, (exchange, revision) in revisions:
            if self.kind(product.solid) != b"MANIFOLD_SOLID_BREP" or exchange.kind(revision.solid) != b"MANIFOLD_SOLID_BREP":
                raise ValueError("A selected STEP product with internal void shells requires CAD export review.")
            old_shell = self.closure(product.shell)
            if old_shell.intersection(owners):
                raise ValueError("Selected STEP products share a boundary definition.")
            owners.update((n, product.solid if n == product.shell else None) for n in old_shell)
            children = sorted(exchange.closure(revision.shell))
            if any(exchange.kind(n) in _SOLID_TYPES for n in children):
                raise ValueError("A donor shell unexpectedly contains a solid root.")
            ids = {old: next_id + n for n, old in enumerate(children)}
            next_id += len(ids)
            if next_id > _MAX_ENTITY:
                raise ValueError("The revised STEP exceeds the native entity numbering limit.")
            grafts[product.solid] = (product.shell, ids[revision.shell], exchange, ids)
        self.assert_private(owners)

        unchanged = sha256()

        def copy(start, end):
            for offset in range(start, end, _COPY_CHUNK):
                chunk = self.data[offset:min(end, offset + _COPY_CHUNK)]
                unchanged.update(chunk)
                output.write(chunk)

        cursor = 0
        for entity in sorted((*owners, *grafts), key=self.start.__getitem__):
            copy(cursor, self.start[entity])
            if entity in grafts:
                old, new, _, _ = grafts[entity]
                refs = references(self.body(entity))
                if len(refs) != 1 or int(refs[0][1]) != old:
                    raise ValueError(f"Unexpected solid header at #{entity}.")
                start, end = refs[0].span()
                value = self.value[entity]
                copy(self.start[entity], value + start)
                output.write(b"#%d" % new)
                copy(value + end, self.end[entity])
            cursor = self.end[entity]
        copy(cursor, self.footer)
        for _, _, exchange, ids in grafts.values():
            for old, new in ids.items():
                body = exchange.body(old)
                cursor = 0
                output.write(b"#%d = " % new)
                for match in references(body):
                    start, end = match.span()
                    output.write(body[cursor:start])
                    output.write(b"#%d" % ids[int(match[1])])
                    cursor = end
                output.write(body[cursor:] + b"\n")
        copy(self.footer, len(self.data))
        return {"protectedRecordCount": len(self.ids) - len(owners) - len(grafts),
                "protectedBytesSha256": unchanged.hexdigest(), "removedRecordCount": len(owners),
                "addedRecordCount": sum(len(ids) for _, _, _, ids in grafts.values())}
