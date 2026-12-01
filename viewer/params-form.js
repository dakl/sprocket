const PARAMS_FORM_WORD = /^[A-Za-z_]+$/;

// A parameter form generated from an op's JSON Schema, so a new op gets a form
// the moment it registers and nobody hand-writes one per op.
//
// The pure part (fieldsFor, parseField, applyField) has no DOM, so
// viewer/test/params-form.test.js runs it under node. render() is the thin DOM
// layer over it.
((root) => {
  // The id names the feature and the type picks the schema, so neither is
  // something to edit in place.
  const HIDDEN = new Set(["id", "type"]);

  /**
   * @typedef {"select" | "number" | "text" | "checkbox" | "json"} FieldKind
   * @typedef {{
   *   name: string, kind: FieldKind, required: boolean, description: string,
   *   options: unknown[] | null, value: unknown,
   * }} Field
   * @typedef {{ value: unknown } | { remove: true } | { error: string }} Parsed
   */

  /**
   * @param {OpSchema} schema
   * @returns {FieldKind | null}
   */
  function kindOf(schema) {
    if (schema.const !== undefined) {
      return null;
    }
    if (schema.enum) {
      return "select";
    }
    if (schema.type === "number" || schema.type === "integer") {
      return "number";
    }
    if (schema.type === "string") {
      return "text";
    }
    if (schema.type === "boolean") {
      return "checkbox";
    }
    return "json";
  }

  /// The fields to show for one feature, in the schema's order.
  ///
  /// An optional object or array is shown only when the feature already has
  /// it. A sketch's rect, polygon and circle are alternatives, and offering all
  /// three would invite a document the schema rejects.
  /**
   * @param {OpSchema} schema
   * @param {Feature} feature
   */
  function fieldsFor(schema, feature) {
    const required = new Set(schema.required || []);
    /** @type {Field[]} */
    const fields = [];
    for (const [name, property] of Object.entries(schema.properties || {})) {
      const kind = shownKind(name, property, required.has(name), feature);
      if (kind !== null) {
        fields.push({
          name,
          kind,
          required: required.has(name),
          description: property.description || "",
          options: property.enum || null,
          value: feature[name],
        });
      }
    }
    return fields;
  }

  /// The kind of field to show for one property, or null to leave it out.
  /**
   * @param {string} name
   * @param {OpSchema} property
   * @param {boolean} required
   * @param {Feature} feature
   */
  function shownKind(name, property, required, feature) {
    if (HIDDEN.has(name)) {
      return null;
    }
    const kind = kindOf(property);
    if (kind === "json" && !required && !(name in feature)) {
      return null;
    }
    return kind;
  }

  /// The text a field starts with.
  /** @param {Field} field */
  function textOf(field) {
    if (field.value === undefined) {
      return "";
    }
    if (field.kind === "json") {
      return JSON.stringify(field.value);
    }
    return String(field.value);
  }

  /// One field's text as a value. Returns {value}, {remove: true} for an empty
  /// optional field, or {error}.
  ///
  /// A number field also takes "=expression" over the document's parameters,
  /// which the engine resolves, so it stays a string here.
  /**
   * @param {Field} field
   * @param {string} text
   * @returns {Parsed}
   */
  function parseField(field, text) {
    const trimmed = text.trim();
    if (trimmed === "" && field.kind !== "checkbox") {
      return field.required ? { error: `${field.name} is required` } : { remove: true };
    }
    if (field.kind === "number") {
      return parseNumber(field, trimmed);
    }
    if (field.kind === "checkbox") {
      return { value: text === "true" };
    }
    if (field.kind === "json") {
      return parseJson(field, trimmed);
    }
    return { value: trimmed };
  }

  /**
   * @param {Field} field
   * @param {string} trimmed
   * @returns {Parsed}
   */
  function parseNumber(field, trimmed) {
    if (trimmed.startsWith("=")) {
      return { value: trimmed };
    }
    const number = Number(trimmed);
    return Number.isFinite(number)
      ? { value: number }
      : { error: `${field.name} must be a number` };
  }

  /**
   * @param {Field} field
   * @param {string} trimmed
   * @returns {Parsed}
   */
  function parseJson(field, trimmed) {
    try {
      return { value: JSON.parse(trimmed) };
    } catch {
      // A bare word such as Z or XY is the common case for an axis or a
      // plane, and nobody should have to type the quotes.
      if (PARAMS_FORM_WORD.test(trimmed)) {
        return { value: trimmed };
      }
      return { error: `${field.name} is not valid JSON` };
    }
  }

  /// A copy of `feature` with one field changed. Returns {feature} or {error}.
  /**
   * @param {Feature} feature
   * @param {Field} field
   * @param {string} text
   * @returns {{ feature: Feature } | { error: string }}
   */
  function applyField(feature, field, text) {
    const parsed = parseField(field, text);
    if ("error" in parsed) {
      return { error: parsed.error };
    }
    if ("remove" in parsed) {
      const { [field.name]: _removed, ...rest } = feature;
      // A field is never the id or the type (HIDDEN), so both survive the removal.
      return { feature: { ...rest, id: feature.id, type: feature.type } };
    }
    return { feature: { ...feature, [field.name]: parsed.value } };
  }

  /// Draws the form into `container`. `onCommit(feature)` is called with the
  /// whole edited feature, and returns a promise that rejects with an Error
  /// whose message is shown under the form.
  /**
   * @param {HTMLElement} container
   * @param {{
   *   schema: OpSchema, feature: Feature,
   *   onCommit: (feature: Feature) => Promise<unknown>, onClose: () => void,
   * }} options
   */
  function render(container, { schema, feature, onCommit, onClose }) {
    const doc = container.ownerDocument;
    container.innerHTML = "";
    container.appendChild(header(doc, feature, onClose));
    if (schema.description) {
      const description = doc.createElement("div");
      description.className = "properties-description";
      description.textContent = schema.description;
      container.appendChild(description);
    }

    const errorEl = doc.createElement("div");
    errorEl.className = "properties-error";
    errorEl.dataset.testid = "properties-error";

    for (const field of fieldsFor(schema, feature)) {
      const row = doc.createElement("label");
      row.className = "properties-row";
      row.title = field.description;
      const name = doc.createElement("span");
      name.textContent = field.name;
      row.appendChild(name);

      const input = inputFor(doc, field);
      input.addEventListener("change", () => {
        const text =
          input instanceof HTMLInputElement && input.type === "checkbox"
            ? String(input.checked)
            : input.value;
        const result = applyField(feature, field, text);
        if ("error" in result) {
          errorEl.textContent = result.error;
          return;
        }
        errorEl.textContent = "";
        onCommit(result.feature).catch((/** @type {Error} */ error) => {
          errorEl.textContent = error.message;
        });
      });

      row.appendChild(input);
      container.appendChild(row);
    }
    container.appendChild(errorEl);
  }

  /// The form's title row: the feature's id and type, and a close button.
  /**
   * @param {Document} doc
   * @param {Feature} feature
   * @param {() => void} onClose
   */
  function header(doc, feature, onClose) {
    const row = doc.createElement("div");
    row.className = "properties-header";
    const title = doc.createElement("span");
    title.textContent = `${feature.id} · ${feature.type}`;
    const close = doc.createElement("button");
    close.textContent = "×";
    close.title = "Close";
    close.className = "properties-close";
    close.addEventListener("click", onClose);
    row.append(title, close);
    return row;
  }

  /// The input element for one field, filled with its current value.
  /**
   * @param {Document} doc
   * @param {Field} field
   * @returns {HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement}
   */
  function inputFor(doc, field) {
    let input;
    if (field.kind === "select") {
      input = doc.createElement("select");
      for (const option of field.options ?? []) {
        const item = doc.createElement("option");
        item.value = String(option);
        item.textContent = String(option);
        input.appendChild(item);
      }
      input.value = String(field.value);
    } else if (field.kind === "checkbox") {
      input = doc.createElement("input");
      input.type = "checkbox";
      input.checked = Boolean(field.value);
    } else if (field.kind === "json") {
      input = doc.createElement("textarea");
      input.rows = 3;
      input.spellcheck = false;
      input.value = textOf(field);
    } else {
      input = doc.createElement("input");
      input.type = "text";
      input.autocomplete = "off";
      input.spellcheck = false;
      input.value = textOf(field);
    }
    input.name = field.name;
    input.dataset.testid = `field-${field.name}`;
    return input;
  }

  const api = { fieldsFor, parseField, applyField, textOf, render };
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  } else {
    root.ParamsForm = api;
  }
})(globalThis);
