---
'@mawesome/dependency-audit': patch
---

Pick the declaration file that TypeScript picks from `exports`, including `types@<range>` conditions, and match every TypeScript version range form. Declarations behind a package's own `#` import aliases are now scanned too.
