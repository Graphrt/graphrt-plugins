/**
 * pptx-template's `read`: the inverse of `fill` with the same template map. Reads the deck's texts from
 * the places the map would write and returns them in the shape of the values fill takes. Nothing is written.
 */

export const readOperation = {
  name: "read",
  title: "Read a PowerPoint deck with a template map",
  description: "Reads the texts of a .pptx deck from the places a template map names, the inverse of fill with the same map: every value fill would write from a lone {{path}} reference (a box's text, a paragraph, the text after a label, a section, a pattern match, a table row) comes back at that path, so the result has the shape of the values fill takes. Nothing is written. Returns the values, flags for slides, boxes, paragraphs and table rows not found, and the slide count",
  parameters: {
    type: "object",
    properties: {
      template: { type: "string", description: "The .pptx deck inside PPTX_TEMPLATE_INPUT_DIRS (or PPTX_TEMPLATE_OUTPUT_DIR): absolute, ~/..., or relative to the first input folder. It is read, never changed" },
      map: { type: "string", description: "The template map: a .yaml/.yml/.json file inside PPTX_TEMPLATE_INPUT_DIRS, the same one fill uses (see TEMPLATE-MAP.md)" },
      values: { type: "object", description: "Only what the map needs to choose slides and items: the lists named by for_each with the fields used in match, label and row labels, e.g. {\"stores\": [{\"name\": \"Kemang\"}, {\"name\": \"Dago\"}]}. The texts read are added to these items" },
    },
    required: ["template", "map"],
  },
  run: async ({ client, args, signal }) => {
    const result = await client.read({ template: args.template, map: args.map, values: args.values ?? {}, signal });
    return { data: { values: result.values, flags: result.flags, slides: result.slides } };
  },
};
