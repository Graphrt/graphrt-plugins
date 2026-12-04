# three-render operations

Generated from `definition.mjs` by `npm run sync` — do not edit by hand.

Each operation is a node `three-render.<operation>` (outputs `data`, `next_cursor`) and a tool `<operation>`.
**Bold** parameters are required.

| Operation | Description | Parameters |
|-----------|-------------|------------|
| `list_templates` | Lists the 3D scene templates (text-3d, product-spin, logo-reveal and your own) with their parameters, colours and defaults; faults in a template file are listed in `problems` |  |
| `render_scene` | Renders a 3D scene template (text, product spin, logo reveal) to a video file with three.js, on the CPU: mp4, or webm / mov / a PNG sequence with a transparent background to lay over another video (10 s of 1080x1920 at 30 fps takes 4 to 7 s) | **scene**, format, supersample, output_name |
| `render_preview` | Renders one frame of a 3D scene at a time as a PNG (transparent backgrounds stay transparent), to check colours and layout before a full render | **scene**, time, supersample, output_name |
