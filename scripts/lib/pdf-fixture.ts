/** Small, valid PDF fixtures with explicit object offsets and no external files. */
function document(objects: string[], trailer = ""): Buffer {
	let pdf = "%PDF-1.4\n";
	const offsets = objects.map((object, index) => {
		const offset = pdf.length;
		pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
		return offset;
	});
	const xref = pdf.length;
	pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
	for (const offset of offsets) pdf += `${String(offset).padStart(10, "0")} 00000 n \n`;
	pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R ${trailer} >>\nstartxref\n${xref}\n%%EOF\n`;
	return Buffer.from(pdf, "ascii");
}

function stream(data: string, attributes = ""): string {
	return `<< /Length ${data.length} ${attributes} >>\nstream\n${data}\nendstream`;
}

function textLine(line: string, index: number): string {
	// The built-in Chinese font uses a standard PDF CMap, just like a ReportLab CID font.
	const chinese = /[^\u0000-\u00FF]/.test(line);
	const bytes = Buffer.from(line, chinese ? "utf16le" : "latin1");
	if (chinese) bytes.swap16();
	return `BT /${chinese ? "CJK" : "F1"} 12 Tf 1 0 0 1 40 ${550 - index * 16} Tm <${bytes.toString("hex")}> Tj ET`;
}

export function pdfFixture(pages: readonly (readonly string[] | "scan")[]): Buffer {
	const objects = [
		"<< /Type /Catalog /Pages 2 0 R >>",
		`<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_, index) => `${6 + index * 2} 0 R`).join(" ")}] >>`,
		"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
		`<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light /Encoding /UniGB-UCS2-H
		/DescendantFonts [<< /Type /Font /Subtype /CIDFontType0 /BaseFont /STSong-Light /DW 1000
		/CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 0 >>
		/FontDescriptor << /Type /FontDescriptor /FontName /STSong-Light /Flags 6
		/FontBBox [-25 -254 1000 880] /ItalicAngle 0 /Ascent 752 /Descent -271 /CapHeight 737 /StemV 91 >> >>] >>`,
		// A 1-bit raster XObject. Its visible pixels have no text layer.
		stream("003c66667e666600>", "/Type /XObject /Subtype /Image /Width 8 /Height 8 /ColorSpace /DeviceGray /BitsPerComponent 1 /Filter /ASCIIHexDecode"),
	];
	for (const page of pages) {
		const contents = page === "scan" ? "q 128 0 0 128 40 400 cm /Scan Do Q" : page.map(textLine).join("\n");
		objects.push(
			`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 500 600] /Contents ${objects.length + 2} 0 R
			/Resources << /Font << /F1 3 0 R /CJK 4 0 R >> /XObject << /Scan 5 0 R >> >> >>`,
			stream(contents),
		);
	}
	return document(objects);
}

export function passwordProtectedPdfFixture(): Buffer {
	// Standard Security Handler revision 2 values from a pypdf fixture with password "fixture-password".
	const id = "3039353331666338613730316337306237633732333030363835363236386463";
	return document([
		"<< /Type /Catalog /Pages 2 0 R >>",
		"<< /Type /Pages /Count 1 /Kids [3 0 R] >>",
		"<< /Type /Page /Parent 2 0 R /Resources << >> /MediaBox [0 0 100 100] >>",
		`<< /Filter /Standard /V 1 /R 2 /Length 40 /P -4
		/O <4d9837273669343048bc8cb3fa449c1f0b865eaffe9688b12b61576beb3a2c2c>
		/U <1ceb9176c577522ec600bc2c80d200f55f11dbfb1f79246393d29a1481038e3f> >>`,
	], `/ID [<${id}> <${id}>] /Encrypt 4 0 R`);
}
