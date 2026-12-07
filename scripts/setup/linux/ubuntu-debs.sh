# Shared by the install scripts: fetch Ubuntu packages (and their missing
# dependencies) without root, verified against apt's SHA512 sums.
#
#   fetch_ubuntu_closure <downloadDir> <skipRegex> <package>...
#
# Packages already installed on the system are skipped, as are names matching
# skipRegex (e.g. fonts). Files come from UBUNTU_MIRROR rather than the system's
# configured mirror, which may be unreachable from sandboxes and CI runners.

ubuntu_mirror() {
	if [ -n "${UBUNTU_MIRROR:-}" ]; then echo "$UBUNTU_MIRROR"
	elif [ "$(dpkg --print-architecture)" = amd64 ]; then echo http://archive.ubuntu.com/ubuntu
	else echo http://ports.ubuntu.com/ubuntu-ports; fi
}

fetch_ubuntu_closure() {
	local dl=$1 skip=$2; shift 2
	local mirror; mirror=$(ubuntu_mirror)
	mkdir -p "$dl"
	local pkg line pool file sha
	for pkg in $(apt-cache depends --recurse --no-recommends --no-suggests --no-conflicts \
			--no-breaks --no-replaces --no-enhances "$@" | grep -v '^[ <]' | sort -u); do
		[ "$(dpkg-query -W -f='${Status}' "$pkg" 2>/dev/null)" = "install ok installed" ] && continue
		[ -n "$skip" ] && echo "$pkg" | grep -Eq "$skip" && continue
		line=$(apt-get download --print-uris "$pkg" 2>/dev/null | head -1)
		[ -n "$line" ] || continue
		pool=$(echo "$line" | sed -E "s#^'[^']*/(pool/[^']*)'.*#\1#")
		file=$(echo "$line" | awk '{print $2}')
		sha=$(echo "$line" | sed -E 's/.*SHA512:([0-9a-f]+).*/\1/')
		if [ ! -f "$dl/$file" ]; then
			echo "    $file"
			curl -sSfL --retry 3 -o "$dl/$file.part" "$mirror/$pool" && mv "$dl/$file.part" "$dl/$file"
		fi
		(cd "$dl" && echo "$sha  $file" | sha512sum -c --quiet -)
	done
}
