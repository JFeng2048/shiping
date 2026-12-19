// fpm 1.9.3 (bundled with electron-builder) passes the build root to rpmbuild
// as `--define buildroot ...`. rpm 6 (Fedora 45) ignores that and builds in
// `<_builddir>/<name>-<version>-build/BUILDROOT`, so every file fpm staged in
// BUILD is reported missing. Make %install copy the staged tree into the
// buildroot rpmbuild actually uses; on older rpm both paths are identical.
import fs from 'node:fs'

const specFile = process.argv[2]
if (!specFile) {
  console.error('fpm-editor: no spec file given')
  process.exit(1)
}

const spec = fs.readFileSync(specFile, 'utf8')
const marker = '%install\n# noop'
const install = `%install
if [ "%{buildroot}" != "%{_topdir}/BUILD" ]; then
  mkdir -p "%{buildroot}"
  for entry in "%{_topdir}/BUILD"/*; do
    [ -e "$entry" ] || continue
    case "$(basename "$entry")" in *-build) continue ;; esac
    cp -a "$entry" "%{buildroot}/"
  done
fi`

if (spec.includes(marker)) {
  fs.writeFileSync(specFile, spec.replace(marker, install))
}
