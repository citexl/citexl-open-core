# Third-party credits

CiteXL Open Core learned from two open-source projects and includes one icon set. This file says what came from where, so the credit is on record and any copied code keeps its notice.

## Projects learned from

### open-seo

- Repository: https://github.com/every-app/open-seo
- Licence: MIT, Copyright (c) 2026 Ben Senescu.
- What we took: ideas, data-model shapes, structure, wording and layouts. No source file was copied. If code is ever copied from it, keep the MIT notice below with that code, and add this header to the file: `// Portions adapted from open-seo (https://github.com/every-app/open-seo), MIT, Copyright (c) 2026 Ben Senescu. See docs/THIRD_PARTY.md.`

### Limelit Open

- Repository: https://github.com/limelit-co/open
- Licence: Apache License 2.0, Copyright 2026 Limelit.
- What we took: ideas only, such as the shape of a tool result that carries its sample size, and dashboard design ideas. It is written in Go and nothing was copied. If code were ever copied from it, the Apache-2.0 licence text, its NOTICE file and a statement of changes would have to travel with that code.

## MIT notice (applies to any code copied from open-seo)

```
MIT License

Copyright (c) 2026 Ben Senescu

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Icons

`app/src/components/ui/Icons.astro` contains icons from Lucide (https://lucide.dev), under the ISC licence. Its copyright and permission notice stays in that file's header, as the licence requires.

## Dependencies

npm dependencies keep their own licences. Each package carries its licence in `node_modules` after `npm install`.
