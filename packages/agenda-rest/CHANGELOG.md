# agenda-rest

## 6.1.10

### Patch Changes

- Updated dependencies [dc2b21b]
- Updated dependencies [796bdc4]
- Updated dependencies [c71faf5]
- Updated dependencies [c2f32e7]
- Updated dependencies [9e47cce]
- Updated dependencies [eb92c27]
- Updated dependencies [77c1b0b]
- Updated dependencies [97cf059]
- Updated dependencies [15fca2e]
- Updated dependencies [215dd8a]
- Updated dependencies [dea7894]
  - agenda@6.3.0
  - @agendajs/mongo-backend@5.0.0

## 6.1.9

### Patch Changes

- Updated dependencies [c94d23d]
- Updated dependencies [d0c76d6]
- Updated dependencies [6a9c967]
- Updated dependencies [66b5ee2]
- Updated dependencies [d5a879c]
- Updated dependencies [5e422a4]
  - agenda@6.2.9
  - @agendajs/mongo-backend@4.0.6

## 6.1.8

### Patch Changes

- Updated dependencies [6f57ce1]
- Updated dependencies [d5ae838]
- Updated dependencies [1f4d6a5]
  - agenda@6.2.8
  - @agendajs/mongo-backend@4.0.5

## 6.1.7

### Patch Changes

- Updated dependencies [09fcbef]
- Updated dependencies [554c3ed]
- Updated dependencies [a90c4ec]
- Updated dependencies [57898fa]
- Updated dependencies [ebf0f81]
- Updated dependencies [17a68fa]
- Updated dependencies [6fa9b56]
- Updated dependencies [63de5c2]
- Updated dependencies [dae0702]
- Updated dependencies [3bc8ebc]
- Updated dependencies [6d19660]
- Updated dependencies [6e691fc]
- Updated dependencies [fc7b7c1]
  - agenda@6.2.7
  - @agendajs/mongo-backend@4.0.4

## 6.1.6

### Patch Changes

- Updated dependencies [3369032]
- Updated dependencies [a072e7b]
- Updated dependencies [d90be16]
- Updated dependencies [42d17a3]
- Updated dependencies [2b6c926]
- Updated dependencies [4823fa7]
- Updated dependencies [c419abe]
- Updated dependencies [cb27747]
- Updated dependencies [1edf8bc]
- Updated dependencies [ea7c773]
- Updated dependencies [08b1e22]
- Updated dependencies [3708f9a]
- Updated dependencies [24e7591]
- Updated dependencies [fd01a64]
  - agenda@6.2.6
  - @agendajs/mongo-backend@4.0.3

## 6.1.5

### Patch Changes

- b5994e9: docs: add agenda-rest README
- Updated dependencies [96d4069]
- Updated dependencies [4a3db25]
  - @agendajs/mongo-backend@4.0.2
  - agenda@6.2.5

## 6.1.4

### Patch Changes

- Updated dependencies [c386cd6]
  - agenda@6.2.4
  - @agendajs/mongo-backend@4.0.1

## 6.1.3

### Patch Changes

- Updated dependencies [57174c5]
  - @agendajs/mongo-backend@4.0.0

## 6.1.2

### Patch Changes

- Updated dependencies [d365969]
- Updated dependencies [f9437cc]
- Updated dependencies [38530b6]
- Updated dependencies [be3acda]
  - agenda@6.2.3
  - @agendajs/mongo-backend@3.2.0

## 6.1.1

### Patch Changes

- 75bb2ba: Add "default" export condition to all packages to support CommonJS require()

  The exports map only specified the "import" condition, which prevented CommonJS projects from using require() to load these packages. Node.js require() matches "require" or "default" conditions, not "import". With require(esm) now stable in Node.js 20.19+, 22.12+, and 24+, adding a "default" condition allows CJS projects to consume these ESM packages directly.

- Updated dependencies [75bb2ba]
  - agenda@6.2.2
  - @agendajs/mongo-backend@3.1.1

## 6.1.0

### Minor Changes

- 045fe5e: CVE-2026-25128 by overriding fast-xml-parser to ^5.3.4 in root package.json

### Patch Changes

- Updated dependencies [fb05ddd]
- Updated dependencies [045fe5e]
  - agenda@6.2.1
  - @agendajs/mongo-backend@3.1.0

## 6.0.3

### Patch Changes

- Security: Fix CVE-2026-25128 (fast-xml-parser RangeError DoS) via pnpm override to ^5.3.4

## 6.0.2

### Patch Changes

- Updated dependencies [758cb99]
- Updated dependencies [09e7b54]
  - agenda@6.2.0
  - @agendajs/mongo-backend@3.0.0

## 6.0.1

### Patch Changes

- Updated dependencies [c34ae31]
- Updated dependencies [9c6843e]
- Updated dependencies [605ba67]
- Updated dependencies [304c764]
  - agenda@6.1.0
  - @agendajs/mongo-backend@2.0.0

## 6.0.0

### Patch Changes

- 7b262a6: Refactor: Move MongoDB backend to separate package
- Updated dependencies [c23769b]
- Updated dependencies [5d53d72]
- Updated dependencies [7b262a6]
- Updated dependencies [457adf6]
- Updated dependencies [0f80e59]
- Updated dependencies [c946a23]
- Updated dependencies [4a3f8ed]
- Updated dependencies [b10bf2d]
- Updated dependencies [0aa54be]
- Updated dependencies [b4db892]
- Updated dependencies [6420cdd]
- Updated dependencies [f8e62ee]
- Updated dependencies [bfbeb12]
- Updated dependencies [225a9f8]
- Updated dependencies [073e62d]
- Updated dependencies [e6b3354]
- Updated dependencies [fda16c1]
- Updated dependencies [ce647d2]
- Updated dependencies [94f7e9b]
- Updated dependencies [f8e62ee]
  - agenda@6.0.0
  - @agendajs/mongo-backend@1.0.0

## 6.0.0-alpha.0

### Patch Changes

- 7b262a6: Refactor: Move MongoDB backend to separate package
- Updated dependencies [7b262a6]
- Updated dependencies [457adf6]
- Updated dependencies [c946a23]
- Updated dependencies [4a3f8ed]
- Updated dependencies [f8e62ee]
- Updated dependencies [bfbeb12]
- Updated dependencies [225a9f8]
- Updated dependencies [073e62d]
- Updated dependencies [94f7e9b]
- Updated dependencies [f8e62ee]
  - agenda@6.0.0-alpha.0
  - @agendajs/mongo-backend@1.0.0-alpha.0
