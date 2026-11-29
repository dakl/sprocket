const MODIFY_MM_SUFFIX = /\s*mm$/i;

// The Modify tools' panels: which fields each tool asks for, and the feature
// its values make. Pure functions with no DOM, so viewer/test/modify.test.js
// runs them under node. index.html draws the fields and sends the feature.
((root) => {
  /** @param {number} value */
  const POSITIVE = (value) => Number.isFinite(value) && value > 0;

  /**
   * One field on a tool's panel.
   * @typedef {{
   *   name: string, label: string, type: string, value: unknown, options?: string[],
   *   dynamic?: boolean, signed?: boolean, anyNumber?: boolean, integer?: boolean, min?: number,
   *   showWhen?: Record<string, unknown[]>, hideWhen?: Record<string, unknown>,
   *   onlyWithFace?: boolean,
   * }} ToolField
   * @typedef {{ title: string, fields: ToolField[] }} Tool
   * @typedef {Record<string, unknown>} Values What the panel's fields hold, by name.
   * @typedef {{ value: unknown, label: string }} Option
   * @typedef {{
   *   base?: unknown, tool?: unknown, edges?: unknown, faces?: unknown, face?: unknown,
   *   open?: unknown, axis?: unknown, profile?: unknown, point?: number[], normal?: number[],
   *   choices?: Record<string, Record<string, unknown>>,
   * }} Target What a tool builds on and what was picked, already turned into selectors.
   * @typedef {{
   *   box?: number[], face?: number[], diameter?: number, at?: number[],
   *   options?: Record<string, Option[]>,
   * }} Scale What starting values are sized from.
   * @typedef {{
   *   values: Values, target: Target, number: (name: string) => number,
   *   choice: (name: string) => unknown, into: unknown, mode: { mode?: string },
   * }} Panel
   * @typedef {NewFeature | { error: string }} Built
   */

  // `showWhen` names another field's value that must hold for this one to show.
  // A `dynamic` select has its choices made when the tool opens, from what the
  // document and the selection hold: {value, label} items in `target.options[name]`,
  // and what each value means in `target.choices[name][value]`.
  // `signed` takes any number but zero, `anyNumber` takes zero too, and
  // `integer` takes a whole number of at least `min`.
  const SAME = { value: "same", label: "This body" };
  const TOOLS = {
    fillet: {
      title: "Fillet",
      fields: [{ name: "radius", label: "Radius", type: "number", value: 1 }],
    },
    chamfer: {
      title: "Chamfer",
      fields: [{ name: "length", label: "Distance", type: "number", value: 1 }],
    },
    shell: {
      title: "Shell",
      fields: [
        { name: "thickness", label: "Thickness", type: "number", value: 2 },
        { name: "outward", label: "Outward", type: "checkbox", value: false },
        {
          name: "closed",
          label: "No open face",
          type: "checkbox",
          value: false,
          onlyWithFace: true,
        },
      ],
    },
    revolve: {
      title: "Revolve",
      fields: [
        { name: "axis", label: "Axis", type: "select", options: ["X", "Y", "Z"], value: "Y" },
        { name: "angle", label: "Angle", type: "number", value: 360 },
      ],
    },
    hole: {
      title: "Hole",
      fields: [
        {
          name: "kind",
          label: "Kind",
          type: "select",
          options: ["simple", "counterbore", "countersink"],
          value: "simple",
        },
        {
          name: "diameter",
          label: "Diameter",
          type: "number",
          value: 4,
          // A tapped hole drills the tap drill for its Size.
          hideWhen: { tapped: true },
        },
        { name: "depth", label: "Depth", type: "number", value: 5, hideWhen: { through: true } },
        { name: "through", label: "Through", type: "checkbox", value: false },
        {
          name: "head_diameter",
          label: "Head dia",
          type: "number",
          value: 8,
          showWhen: { kind: ["counterbore", "countersink"] },
        },
        {
          name: "head_depth",
          label: "Head depth",
          type: "number",
          value: 3,
          showWhen: { kind: ["counterbore"] },
        },
        {
          name: "head_angle",
          label: "Angle",
          type: "number",
          value: 90,
          showWhen: { kind: ["countersink"] },
        },
      ],
    },
    plane: {
      title: "Offset plane",
      fields: [
        { name: "plane", label: "From", type: "select", dynamic: true, value: "" },
        { name: "offset", label: "Offset", type: "number", signed: true, value: 10 },
      ],
    },
    axis: { title: "Axis", fields: [] },
    point: {
      title: "Point",
      fields: [
        { name: "x", label: "X", type: "number", anyNumber: true, value: 0 },
        { name: "y", label: "Y", type: "number", anyNumber: true, value: 0 },
        { name: "z", label: "Z", type: "number", anyNumber: true, value: 0 },
      ],
    },
    mirror: {
      title: "Mirror",
      fields: [
        { name: "plane", label: "Plane", type: "select", dynamic: true, value: "" },
        { name: "into", label: "Into", type: "select", dynamic: true, value: "same" },
        {
          name: "mode",
          label: "Mode",
          type: "select",
          options: ["join", "cut"],
          value: "join",
          hideWhen: { into: "same" },
        },
      ],
    },
    linear: {
      title: "Linear pattern",
      fields: [
        { name: "direction", label: "Direction", type: "select", dynamic: true, value: "" },
        { name: "count", label: "Count", type: "number", integer: true, min: 2, value: 3 },
        { name: "spacing", label: "Spacing", type: "number", signed: true, value: 10 },
        { name: "into", label: "Into", type: "select", dynamic: true, value: "same" },
        {
          name: "mode",
          label: "Mode",
          type: "select",
          options: ["join", "cut"],
          value: "join",
          hideWhen: { into: "same" },
        },
      ],
    },
    circular: {
      title: "Circular pattern",
      fields: [
        { name: "axis", label: "Axis", type: "select", dynamic: true, value: "" },
        { name: "count", label: "Count", type: "number", integer: true, min: 2, value: 6 },
        { name: "angle", label: "Angle", type: "number", value: 360 },
        { name: "into", label: "Into", type: "select", dynamic: true, value: "same" },
        {
          name: "mode",
          label: "Mode",
          type: "select",
          options: ["join", "cut"],
          value: "join",
          hideWhen: { into: "same" },
        },
      ],
    },
    combine: {
      title: "Combine",
      fields: [
        { name: "target", label: "Target", type: "select", dynamic: true, value: "" },
        { name: "tool", label: "Tool", type: "select", dynamic: true, value: "" },
        {
          name: "mode",
          label: "Mode",
          type: "select",
          options: ["join", "cut", "intersect"],
          value: "join",
        },
      ],
    },
  };

  // The M6 ops. Each new body or combine choice is "Into": a new body, or a body the result joins, cuts or intersects.
  const NEW_BODY = { value: "new", label: "New body" };
  const NO_SECTION = { value: "none", label: "None" };
  const INTO_FIELDS = [
    { name: "into", label: "Into", type: "select", dynamic: true, value: "new" },
    {
      name: "mode",
      label: "Mode",
      type: "select",
      options: ["join", "cut", "intersect"],
      value: "join",
      hideWhen: { into: "new" },
    },
  ];
  /// ISO 262 sizes: [designation, nominal mm, coarse pitch, fine pitches]. The
  /// engine's thread op takes the designation, and `pitch` for a fine one.
  /** @type {Array<[string, number, number, number[]]>} */
  const ISO_SIZES = [
    ["M1.6", 1.6, 0.35, [0.2]],
    ["M1.8", 1.8, 0.35, [0.2]],
    ["M2", 2, 0.4, [0.25]],
    ["M2.5", 2.5, 0.45, [0.35]],
    ["M3", 3, 0.5, [0.35]],
    ["M3.5", 3.5, 0.6, [0.35]],
    ["M4", 4, 0.7, [0.5]],
    ["M5", 5, 0.8, [0.5]],
    ["M6", 6, 1, [0.75]],
    ["M7", 7, 1, [0.75]],
    ["M8", 8, 1.25, [1, 0.75]],
    ["M10", 10, 1.5, [1.25, 1]],
    ["M12", 12, 1.75, [1.5, 1.25]],
    ["M14", 14, 2, [1.5]],
    ["M16", 16, 2, [1.5]],
    ["M18", 18, 2.5, [2, 1.5]],
    ["M20", 20, 2.5, [2, 1.5]],
    ["M22", 22, 2.5, [2, 1.5]],
    ["M24", 24, 3, [2]],
    ["M27", 27, 3, [2]],
    ["M30", 30, 3.5, [2]],
    ["M33", 33, 3.5, [2]],
    ["M36", 36, 4, [3]],
  ];
  /// The Size choices: each coarse size, then its fine ones as "M8x1".
  const THREAD_CHOICES = ISO_SIZES.flatMap(([name, , , fine]) => [
    name,
    ...fine.map((pitch) => `${name}x${pitch}`),
  ]);
  /** @typedef {{designation: string, pitch?: number, hand?: string, modeled?: boolean, clearance?: number, ends?: string}} ThreadFit */
  /** @typedef {ThreadFit & {type: string, base: unknown, face: unknown, length?: number, offset?: number, from_end?: boolean}} ThreadFeature */
  /** @typedef {{type: string, base: unknown, points: number[][], direction: number[], kind: string, diameter?: number, thread?: ThreadFit, through?: boolean, depth?: number, head_diameter?: number, head_depth?: number, head_angle?: number}} HoleFeature */
  /// {designation, pitch?} for a Size choice: a fine one carries its pitch.
  /**
   * @param {unknown} choice
   * @returns {ThreadFit}
   */
  function threadChoice(choice) {
    const [designation = "", pitch] = String(choice).split("x");
    return pitch ? { designation, pitch: Number(pitch) } : { designation };
  }
  /// The thread fields a thread op and a tapped hole share: length, offset and the
  /// end it runs from are the thread op's own.
  /** @type {(prefix: string, showWhen?: Record<string, unknown[]>) => ToolField[]} */
  const THREAD_FIT_FIELDS = (prefix, showWhen) => [
    {
      name: `${prefix}hand`,
      label: "Hand",
      type: "select",
      options: ["right", "left"],
      value: "right",
      ...(showWhen ? { showWhen } : {}),
    },
    {
      name: `${prefix}modeled`,
      label: "Modeled",
      type: "checkbox",
      value: false,
      ...(showWhen ? { showWhen } : {}),
    },
    {
      name: `${prefix}clearance`,
      label: "Clearance",
      type: "select",
      options: ["0", "0.2", "0.3", "0.4"],
      value: "0",
      showWhen: { ...showWhen, [`${prefix}modeled`]: [true] },
    },
    {
      name: `${prefix}ends`,
      label: "Ends",
      type: "select",
      options: ["auto", "square", "fade", "chamfer"],
      value: "auto",
      showWhen: { ...showWhen, [`${prefix}modeled`]: [true] },
    },
  ];
  /// The thread fields from the panel's values and Size `choice`, without the defaults.
  /**
   * @param {Values} values
   * @param {string} prefix
   * @param {unknown} choice
   * @returns {ThreadFit}
   */
  function threadFit(values, prefix, choice) {
    const fit = threadChoice(choice);
    if (values[`${prefix}hand`] === "left") {
      fit.hand = "left";
    }
    if (values[`${prefix}modeled`]) {
      fit.modeled = true;
      const clearance = Number(values[`${prefix}clearance`]);
      if (clearance > 0) {
        fit.clearance = clearance;
      }
      if (values[`${prefix}ends`] !== "auto") {
        fit.ends = String(values[`${prefix}ends`]);
      }
    }
    return fit;
  }
  // A tapped hole: Size replaces Diameter, which becomes the tap drill.
  /** @type {ToolField[]} */ (TOOLS.hole.fields).push(
    { name: "tapped", label: "Tapped", type: "checkbox", value: false },
    {
      name: "tap_size",
      label: "Size",
      type: "select",
      options: THREAD_CHOICES,
      value: "M4",
      showWhen: { tapped: [true] },
    },
    ...THREAD_FIT_FIELDS("tap_", { tapped: [true] }),
  );
  Object.assign(TOOLS, {
    draft: {
      title: "Draft",
      fields: [
        { name: "neutral", label: "Neutral", type: "select", dynamic: true, value: "XY" },
        { name: "angle", label: "Angle", type: "number", signed: true, value: 3 },
      ],
    },
    split: {
      title: "Split",
      fields: [
        { name: "plane", label: "Plane", type: "select", dynamic: true, value: "" },
        {
          name: "keep",
          label: "Keep",
          type: "select",
          options: ["both", "above", "below"],
          value: "both",
        },
      ],
    },
    thread: {
      title: "Thread",
      fields: [
        {
          name: "designation",
          label: "Size",
          type: "select",
          options: THREAD_CHOICES,
          value: "M3",
        },
        { name: "full", label: "Full length", type: "checkbox", value: true },
        { name: "length", label: "Length", type: "number", value: 5, showWhen: { full: [false] } },
        {
          name: "offset",
          label: "Offset",
          type: "number",
          anyNumber: true,
          value: 0,
          showWhen: { full: [false] },
        },
        {
          name: "from_end",
          label: "From other end",
          type: "checkbox",
          value: false,
          showWhen: { full: [false] },
        },
        ...THREAD_FIT_FIELDS(""),
      ],
    },
    sweep: {
      title: "Sweep",
      fields: [
        { name: "path", label: "Path", type: "select", dynamic: true, value: "" },
        ...INTO_FIELDS,
      ],
    },
    loft: {
      title: "Loft",
      fields: [
        { name: "first", label: "From", type: "select", dynamic: true, value: "" },
        { name: "second", label: "To", type: "select", dynamic: true, value: "" },
        { name: "third", label: "Then", type: "select", dynamic: true, value: "none" },
        { name: "ruled", label: "Ruled", type: "checkbox", value: false },
        ...INTO_FIELDS,
      ],
    },
    primitive: {
      title: "Primitive",
      fields: [
        {
          name: "shape",
          label: "Shape",
          type: "select",
          options: ["box", "cylinder", "cone", "sphere", "torus"],
          value: "box",
        },
        { name: "plane", label: "Plane", type: "select", dynamic: true, value: "XY" },
        { name: "x", label: "Centre u", type: "number", anyNumber: true, value: 0 },
        { name: "y", label: "Centre v", type: "number", anyNumber: true, value: 0 },
        { name: "width", label: "Width", type: "number", value: 20, showWhen: { shape: ["box"] } },
        { name: "depth", label: "Depth", type: "number", value: 20, showWhen: { shape: ["box"] } },
        {
          name: "radius",
          label: "Radius",
          type: "number",
          value: 10,
          showWhen: { shape: ["cylinder", "cone", "sphere"] },
        },
        {
          name: "top_radius",
          label: "Top radius",
          type: "number",
          anyNumber: true,
          value: 0,
          showWhen: { shape: ["cone"] },
        },
        {
          name: "height",
          label: "Height",
          type: "number",
          value: 20,
          showWhen: { shape: ["box", "cylinder", "cone"] },
        },
        {
          name: "major_radius",
          label: "Ring radius",
          type: "number",
          value: 15,
          showWhen: { shape: ["torus"] },
        },
        {
          name: "minor_radius",
          label: "Tube radius",
          type: "number",
          value: 4,
          showWhen: { shape: ["torus"] },
        },
        ...INTO_FIELDS,
      ],
    },
    move: {
      title: "Move",
      fields: [
        { name: "copy", label: "Copy", type: "checkbox", value: false },
        { name: "dx", label: "X", type: "number", anyNumber: true, value: 0 },
        { name: "dy", label: "Y", type: "number", anyNumber: true, value: 0 },
        { name: "dz", label: "Z", type: "number", anyNumber: true, value: 0 },
        { name: "axis", label: "Turn about", type: "select", dynamic: true, value: "Z" },
        { name: "angle", label: "Angle", type: "number", anyNumber: true, value: 0 },
      ],
    },
  });

  /** Every tool by kind, as one table. */
  const TOOL_TABLE = /** @type {Record<string, Tool>} */ (TOOLS);

  /**
   * @param {string} kind
   * @returns {Tool}
   */
  function toolOf(kind) {
    const tool = Object.hasOwn(TOOL_TABLE, kind) ? TOOL_TABLE[kind] : undefined;
    if (!tool) {
      throw new Error(`unknown tool ${kind}`);
    }
    return tool;
  }

  // The sizes the engine reads for each primitive shape.
  /** @type {Record<string, string[]>} */
  const PRIMITIVE_SIZES = {
    box: ["width", "depth", "height"],
    cylinder: ["radius", "height"],
    cone: ["radius", "top_radius", "height"],
    sphere: ["radius"],
    torus: ["major_radius", "minor_radius"],
  };

  /// The smallest ISO size a cylinder of `diameter` mm can take: a hole fits
  /// sizes from its diameter up to 1.25 pitch over, a shaft up to half a pitch
  /// over, so the first nominal at or above the diameter suits both. M3 when unknown.
  /** @param {number} diameter */
  function threadSize(diameter) {
    if (!POSITIVE(diameter)) {
      return "M3";
    }
    const found = ISO_SIZES.find(([, nominal]) => nominal >= diameter - 1e-3) ?? ISO_SIZES.at(-1);
    return found ? found[0] : "M3";
  }

  /// `base` and `mode` for a feature whose "Into" is a body, nothing for a new body.
  /** @param {Values} values */
  function intoFields(values) {
    if (values.into === "new") {
      return {};
    }
    return { base: values.into, ...(values.mode === "join" ? {} : { mode: values.mode }) };
  }

  /// The tools that make a construct feature, which builds no solid.
  const CONSTRUCT_KINDS = ["plane", "axis", "point"];

  /// Whether `field` is on the panel for `values`.
  /**
   * @param {ToolField} field
   * @param {Values} values
   */
  function visible(field, values) {
    const shown = Object.entries(field.showWhen || {}).every(([name, allowed]) =>
      allowed.includes(values[name]),
    );
    const hidden = Object.entries(field.hideWhen || {}).some(
      ([name, value]) => values[name] === value,
    );
    return shown && !hidden;
  }

  /// "2", "2.5" or "2.5 mm" as a number, NaN for anything else.
  /** @param {unknown} text */
  function parseNumber(text) {
    const cleaned = String(text).trim().replace(MODIFY_MM_SUFFIX, "");
    return cleaned === "" ? Number.NaN : Number(cleaned);
  }

  /// A size rounded to a figure a person would type: a tenth below 2 mm, half
  /// a millimetre below 20, a millimetre above. `fallback` when it is not a size.
  /**
   * @param {number} value
   * @param {unknown} fallback
   */
  function nice(value, fallback) {
    if (!POSITIVE(value)) {
      return fallback;
    }
    let step = 1;
    if (value < 2) {
      step = 0.1;
    } else if (value < 20) {
      step = 0.5;
    }
    return Math.max(step, Math.round(Math.round(value / step) * step * 100) / 100);
  }

  /// Starting values that fit the part. `scale` is {box: [x, y, z]} for the
  /// body's bounding box and, for a hole, {face: [a, b]} for the picked face's
  /// two sides. Without it the values are the fixed ones below.
  /// Fillet and chamfer: 5% of the smallest box side. Shell: 8%. Hole: 15% of
  /// the face's smaller side, with its depth and head sized from the diameter
  /// in the proportions of the fixed 4 / 5 / 8 / 3.
  /**
   * @param {string} kind
   * @param {Scale} [scale]
   * @returns {Values}
   */
  function defaults(kind, scale) {
    const { fields } = toolOf(kind);
    /** @type {Values} */
    const values = Object.fromEntries(fields.map((field) => [field.name, field.value]));
    // A dynamic choice starts on the first one offered, unless it names its own default.
    for (const field of fields) {
      const [first] = scale?.options?.[field.name] ?? [];
      if (
        field.dynamic &&
        first &&
        !scale?.options?.[field.name]?.some((item) => item.value === values[field.name])
      ) {
        values[field.name] = first.value;
      }
    }
    const size = Object.hasOwn(SIZED, kind) ? SIZED[kind] : undefined;
    if (scale && size) {
      size(values, scale);
    }
    return values;
  }

  /** @param {Scale} scale */
  const smallestSide = (scale) =>
    scale.box ? Math.min(...scale.box.filter(POSITIVE)) : Number.NaN;

  /// For each tool that sizes itself to the part, how it changes `values`.
  /** @type {Record<string, (values: Values, scale: Scale) => void>} */
  const SIZED = {
    thread: (values, scale) => {
      if (scale.diameter) {
        values.designation = threadSize(scale.diameter);
      }
    },
    point: (values, scale) => {
      if (scale.at) {
        Object.assign(values, { x: scale.at[0], y: scale.at[1], z: scale.at[2] });
      }
    },
    plane: (values, scale) => {
      if (scale.box) {
        values.offset = nice(Math.max(...scale.box) * 0.25, values.offset);
      }
    },
    fillet: (values, scale) => {
      values.radius = nice(smallestSide(scale) * 0.05, values.radius);
    },
    chamfer: (values, scale) => {
      values.length = nice(smallestSide(scale) * 0.05, values.length);
    },
    shell: (values, scale) => {
      values.thickness = nice(smallestSide(scale) * 0.08, values.thickness);
    },
    hole: (values, scale) => {
      if (!scale.face) {
        return;
      }
      const diameter = Number(nice(Math.min(...scale.face) * 0.15, values.diameter));
      values.diameter = diameter;
      values.depth = nice(diameter * 1.25, values.depth);
      values.head_diameter = nice(diameter * 2, values.head_diameter);
      values.head_depth = nice(diameter * 0.75, values.head_depth);
      values.tap_size = threadSize(diameter);
    },
  };

  /// The feature (without an id) for `kind` from the panel's `values`, or
  /// {error}. `target` is {base, edges?, open?, point?, normal?}: the feature
  /// it builds on and what was picked, already turned into selectors.
  /**
   * @param {string} kind
   * @param {Values} values
   * @param {Target} target
   * @returns {Built}
   */
  function featureFor(kind, values, target) {
    for (const field of toolOf(kind).fields) {
      const error = field.type === "number" && visible(field, values) && numberError(field, values);
      if (error) {
        return { error };
      }
    }
    const build = Object.hasOwn(BUILDERS, kind) ? BUILDERS[kind] : undefined;
    if (!build) {
      return { error: `unknown tool ${kind}` };
    }
    // Mirror and the patterns act on the picked body's solid. "Into" is the body the copies join or are cut from.
    /** @type {Panel} */
    const panel = {
      values,
      target,
      number: (name) => parseNumber(values[name]),
      choice: (name) => {
        const found = target.choices?.[name]?.[String(values[name])];
        return found === undefined ? null : found;
      },
      into: values.into === "same" ? target.tool : values.into,
      mode: values.into !== "same" && values.mode === "cut" ? { mode: "cut" } : {},
    };
    return build(panel);
  }

  /// What is wrong with a number field's text, or null when it will do.
  /**
   * @param {ToolField} field
   * @param {Values} values
   */
  function numberError(field, values) {
    const [ok, message] = numberRule(field, parseNumber(values[field.name]));
    return ok ? null : message;
  }

  /// [whether `value` suits `field`, the message when it does not].
  /**
   * @param {ToolField} field
   * @param {number} value
   * @returns {[boolean, string]}
   */
  function numberRule(field, value) {
    if (field.integer) {
      return [
        Number.isInteger(value) && value >= (field.min ?? 0),
        `${field.label} must be a whole number, at least ${field.min}`,
      ];
    }
    if (field.anyNumber) {
      return [Number.isFinite(value), `${field.label} must be a number`];
    }
    if (field.signed) {
      return [Number.isFinite(value) && value !== 0, `${field.label} must be a number, not 0`];
    }
    return [POSITIVE(value), `${field.label} must be a number above 0`];
  }

  /** @param {number} value */
  const rounded = (value) => Math.round(value * 1e4) / 1e4;

  /// A choice the panel needs, or {error} with `message` when it has none.
  /**
   * @param {Panel} panel
   * @param {string} name
   * @param {string} message
   * @param {(picked: unknown) => Built} build
   * @returns {Built}
   */
  function required(panel, name, message, build) {
    const picked = panel.choice(name);
    return picked === null ? { error: message } : build(picked);
  }

  /// For each tool, its feature from the panel: {values, target, number(name),
  /// choice(name), into, mode}. Or {error}.
  /** @type {Record<string, (panel: Panel) => Built>} */
  const BUILDERS = {
    primitive: primitiveFeature,
    move: moveFeature,
    fillet: ({ target, number }) => ({
      type: "fillet",
      base: target.base,
      edges: target.edges,
      radius: number("radius"),
    }),
    chamfer: ({ target, number }) => ({
      type: "chamfer",
      base: target.base,
      edges: target.edges,
      length: number("length"),
    }),
    revolve: ({ values, target, number }) => {
      const angle = number("angle");
      if (angle > 360) {
        return { error: "Angle must be 360 or less" };
      }
      return {
        type: "revolve",
        profile: target.profile,
        axis: values.axis,
        ...(angle === 360 ? {} : { angle }),
      };
    },
    shell: ({ values, target, number }) => {
      /** @type {NewFeature} */
      const feature = { type: "shell", base: target.base, thickness: number("thickness") };
      if (target.open && !values.closed) {
        feature.open = target.open;
      }
      if (values.outward) {
        feature.outward = true;
      }
      return feature;
    },
    hole: holeFeature,
    plane: (panel) =>
      required(panel, "plane", "Pick the plane to start from", (plane) => ({
        type: "plane",
        plane,
        offset: panel.number("offset"),
      })),
    axis: ({ target }) =>
      target.axis
        ? { type: "axis", axis: target.axis }
        : { error: "Pick a round face or an edge first" },
    point: ({ number }) => ({
      type: "point",
      at: [rounded(number("x")), rounded(number("y")), rounded(number("z"))],
    }),
    combine: ({ values }) => {
      if (values.target === values.tool) {
        return { error: "Target and tool must be different bodies" };
      }
      /** @type {Record<string, string>} */
      const operations = { join: "union", cut: "subtract", intersect: "intersect" };
      const operation = operations[String(values.mode)];
      return { type: "boolean", operation, base: values.target, tool: values.tool };
    },
    draft: (panel) => {
      const angle = panel.number("angle");
      if (!(Math.abs(angle) < 45)) {
        return { error: "Angle must be between -45 and 45" };
      }
      return required(panel, "neutral", "Pick the neutral plane", (neutral) => ({
        type: "draft",
        base: panel.target.base,
        faces: panel.target.faces,
        neutral,
        angle,
      }));
    },
    split: (panel) =>
      required(panel, "plane", "Pick the plane to split along", (plane) => ({
        type: "split",
        base: panel.target.tool,
        plane,
        ...(panel.values.keep === "both" ? {} : { keep: panel.values.keep }),
      })),
    thread: threadFeature,
    sweep: ({ values, target }) => {
      if (!values.path) {
        return { error: "Pick the path sketch" };
      }
      if (values.path === target.profile) {
        return { error: "The path must be another sketch than the profile" };
      }
      return {
        type: "sweep",
        profile: target.profile,
        path: { sketch: values.path },
        ...intoFields(values),
      };
    },
    loft: loftFeature,
    mirror: (panel) =>
      required(panel, "plane", "Pick the plane to mirror across", (plane) => ({
        type: "mirror",
        tool: panel.target.tool,
        base: panel.into,
        plane,
        ...panel.mode,
      })),
    linear: (panel) =>
      required(panel, "direction", "Pick the direction", (direction) => ({
        type: "pattern",
        tool: panel.target.tool,
        base: panel.into,
        linear: { direction, count: panel.number("count"), spacing: panel.number("spacing") },
        ...panel.mode,
      })),
    circular: circularFeature,
  };

  /**
   * @param {Panel} panel
   * @returns {Built}
   */
  function primitiveFeature({ values, number, choice }) {
    const shape = String(values.shape);
    /** @type {NewFeature} */
    const feature = { type: "primitive", shape };
    const plane = choice("plane");
    if (plane !== null && plane !== "XY") {
      feature.plane = plane;
    }
    if (number("x") !== 0 || number("y") !== 0) {
      feature.at = [number("x"), number("y")];
    }
    for (const name of PRIMITIVE_SIZES[shape] ?? []) {
      feature[name] = number(name);
    }
    const error = primitiveError(shape, feature);
    if (error) {
      return { error };
    }
    // A cone that comes to a point leaves out its top radius.
    const { top_radius: topRadius, ...rest } = feature;
    const sized = shape === "cone" && topRadius === 0 ? rest : feature;
    return { ...sized, ...intoFields(values) };
  }

  /**
   * @param {string} shape
   * @param {NewFeature} feature
   */
  function primitiveError(shape, feature) {
    if (shape === "cone" && !(Number(feature.top_radius) >= 0)) {
      return "Top radius must be 0 or more";
    }
    if (shape === "torus" && Number(feature.minor_radius) >= Number(feature.major_radius)) {
      return "Tube radius must be smaller than the ring radius";
    }
    return null;
  }

  /**
   * @param {Panel} panel
   * @returns {Built}
   */
  function moveFeature({ values, target, number, choice }) {
    /** @type {NewFeature} */
    const feature = { type: "move", [values.copy ? "tool" : "base"]: target.tool };
    const shift = ["dx", "dy", "dz"].map(number);
    if (shift.some((value) => value !== 0)) {
      feature.translate = shift;
    }
    if (number("angle") !== 0) {
      feature.rotate = { axis: choice("axis") ?? values.axis, angle: number("angle") };
    }
    if (!(feature.translate || feature.rotate)) {
      return { error: "Give a distance or an angle to move it by" };
    }
    return feature;
  }

  /**
   * @param {Panel} panel
   * @returns {Built}
   */
  function holeFeature({ values, target, number }) {
    const { point, normal } = target;
    if (!(point && normal)) {
      return { error: "Pick a face for the hole" };
    }
    /** @type {HoleFeature} */
    const feature = {
      type: "hole",
      base: target.base,
      points: [point.map((value) => Math.round(value * 1e4) / 1e4)],
      direction: normal.map((value) => (value === 0 ? 0 : -Math.round(value * 1e6) / 1e6)),
      kind: String(values.kind),
    };
    // A tapped hole's head must clear the thread, not just the tap drill.
    let bore = number("diameter");
    if (values.tapped) {
      feature.thread = threadFit(values, "tap_", values.tap_size);
      bore = Number(feature.thread.designation.slice(1));
    } else {
      feature.diameter = bore;
    }
    if (values.through) {
      feature.through = true;
    } else {
      feature.depth = number("depth");
    }
    return values.kind === "simple" ? feature : withHead(feature, values, number, bore);
  }

  /// A counterbored or countersunk hole's head, or {error} when it does not clear `bore`.
  /**
   * @param {HoleFeature} feature
   * @param {Values} values
   * @param {(name: string) => number} number
   * @param {number} bore
   * @returns {Built}
   */
  function withHead(feature, values, number, bore) {
    feature.head_diameter = number("head_diameter");
    if (feature.head_diameter <= bore) {
      return {
        error: values.tapped
          ? "Head dia must be larger than the thread"
          : "Head dia must be larger than Diameter",
      };
    }
    if (values.kind === "counterbore") {
      feature.head_depth = number("head_depth");
    } else {
      feature.head_angle = number("head_angle");
    }
    return feature;
  }

  /**
   * @param {Panel} panel
   * @returns {Built}
   */
  function threadFeature({ values, target, number }) {
    /** @type {ThreadFeature} */
    const feature = {
      type: "thread",
      base: target.base,
      face: target.face,
      ...threadFit(values, "", values.designation),
    };
    if (values.full) {
      return feature;
    }
    if (!(number("offset") >= 0)) {
      return { error: "Offset must be 0 or more" };
    }
    feature.length = number("length");
    if (number("offset") > 0) {
      feature.offset = number("offset");
    }
    if (values.from_end) {
      feature.from_end = true;
    }
    return feature;
  }

  /**
   * @param {Panel} panel
   * @returns {Built}
   */
  function loftFeature({ values }) {
    const sections = [values.first, values.second, values.third].filter(
      (id) => id && id !== "none",
    );
    if (sections.length < 2) {
      return { error: "Pick at least two sketches" };
    }
    if (new Set(sections).size !== sections.length) {
      return { error: "Each section must be a different sketch" };
    }
    return {
      type: "loft",
      sections,
      ...(values.ruled ? { ruled: true } : {}),
      ...intoFields(values),
    };
  }

  /**
   * @param {Panel} panel
   * @returns {Built}
   */
  function circularFeature(panel) {
    return required(panel, "axis", "Pick the axis", (axis) => {
      const angle = panel.number("angle");
      if (!(angle > 0 && angle <= 360)) {
        return { error: "Angle must be above 0 and at most 360" };
      }
      return {
        type: "pattern",
        tool: panel.target.tool,
        base: panel.into,
        circular: { axis, count: panel.number("count"), ...(angle === 360 ? {} : { angle }) },
        ...panel.mode,
      };
    });
  }

  const api = {
    TOOLS,
    CONSTRUCT_KINDS,
    SAME,
    NEW_BODY,
    NO_SECTION,
    defaults,
    featureFor,
    nice,
    parseNumber,
    threadChoice,
    threadSize,
    visible,
  };
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  } else {
    root.ViewerModify = api;
  }
})(globalThis);
