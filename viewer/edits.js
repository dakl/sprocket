const EDITS_NUMBER = /^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i;
const EDITS_PARAMETER_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

// Turns what the viewer does into document edits: the one place these rules live.
//
// The viewer speaks in gestures ("extrude this face", "drag this sketch
// corner", "roll back to here"). The daemon speaks in edits. This module is the
// translation. Both the app and a browser send its output to the daemon's
// `apply_edit`, so neither Swift nor Python carries a copy of the rules.
//
// Pure functions with no DOM, so viewer/test/edits.test.js runs them under node.
((root) => {
  const GESTURES = [
    "set_rollback",
    "extrude_face",
    "add_sketch",
    "extrude_sketch",
    "add_feature",
    "update_sketch",
    "update_sketch_entities",
    "update_feature",
    "set_body",
    "rename_group",
    "new_group",
    "delete_group",
    "move_to_group",
    "set_parameter",
    "new_document",
  ];

  /**
   * One document edit for the daemon's apply_edit: {op, ...that op's fields}.
   * set_body passes on the fields the gesture gave.
   * @typedef {{ op: "insert", feature: Feature }
   *   | { op: "update", id: string, feature: Feature }
   *   | { op: "delete", id: string }
   *   | { op: "set_parameter", name: string, value: number | string | null }
   *   | { op: "set_body", id: string, [field: string]: unknown }
   *   | { op: "set_rollback", index: number }
   *   | { op: "set_groups", groups: string[] }} Edit
   * @typedef {{ features: Feature[], rollbackIndex: number }} DocState
   * @typedef {{ sketch: string, bounded_by?: unknown, inside?: unknown }} Profile
   *
   * A gesture as the app or the page sends it. Each rule still checks the
   * fields it needs: the sender is another process.
   * @typedef {{ type: "set_parameter", name: string, value?: number | string | null }} SetParameter
   * @typedef {{ type: "set_body", id: string, name?: string, color?: string | null, material?: string | null, group?: string | null }} SetBody
   * @typedef {{ id: string, group?: string | null }} BodyGroup
   * @typedef {{ type: "rename_group", from: string, to: string, bodies: BodyGroup[], groups: string[] }} RenameGroup
   * @typedef {{ type: "new_group", path: string, groups: string[], ids?: string[] }} NewGroup
   * @typedef {{ type: "delete_group", path: string, bodies: BodyGroup[], groups: string[] }} DeleteGroup
   * @typedef {{ type: "move_to_group", ids: string[], group: string | null }} MoveToGroup
   * @typedef {{ type: "set_rollback", index: number }} SetRollback
   * @typedef {{ type: "extrude_face", distance: number | string, face?: unknown, point?: Vec3, normal?: Vec3 }} ExtrudeFace
   * @typedef {{ type: "add_sketch", plane: unknown, entities?: Entity[], constraints?: Constraint[], polygon?: Uv[] }} AddSketch
   * @typedef {{ type: "extrude_sketch", distance: number | string, profile?: string, profiles?: Profile[] }} ExtrudeSketch
   * @typedef {{ type: "add_feature", feature: NewFeature }} AddFeature
   * @typedef {{ type: "update_sketch", id: string, polygon: Uv[] }} UpdateSketch
   * @typedef {{ type: "update_sketch_entities", id: string, entities: Entity[], constraints?: Constraint[] }} UpdateSketchEntities
   * @typedef {{ type: "update_feature", id: string, feature: Feature }} UpdateFeature
   * @typedef {{ type: "new_document" }} NewDocument
   * @typedef {SetParameter | SetBody | SetRollback | ExtrudeFace | AddSketch | ExtrudeSketch
   *   | AddFeature | UpdateSketch | UpdateSketchEntities | UpdateFeature | NewDocument
   *   | RenameGroup | NewGroup | DeleteGroup | MoveToGroup} Gesture
   */

  /**
   * @param {string} message
   * @returns {never}
   */
  function fail(message) {
    throw new Error(message);
  }

  /**
   * @param {{ type: string }} message
   * @param {...string} keys
   */
  function require_(message, ...keys) {
    const missing = keys.filter((key) => !(key in message));
    if (missing.length > 0) {
      fail(`${message.type} needs ${missing.join(", ")}`);
    }
  }

  /// A group path with each part trimmed: " Arm / Upper " is "Arm/Upper".
  /** @param {unknown} text */
  function groupPath(text) {
    const parts = typeof text === "string" ? text.split("/").map((part) => part.trim()) : [];
    if (parts.length === 0 || parts.some((part) => !part)) {
      fail("a group name must not be empty");
    }
    return parts.join("/");
  }

  /// Whether `group` is `path` or inside it.
  /**
   * @param {unknown} group
   * @param {string} path
   */
  function isUnder(group, path) {
    return typeof group === "string" && (group === path || group.startsWith(`${path}/`));
  }

  /** @param {string[]} list */
  function unique(list) {
    return [...new Set(list)];
  }

  /**
   * @param {string[]} a
   * @param {string[]} b
   */
  function sameList(a, b) {
    return a.length === b.length && a.every((item, index) => item === b[index]);
  }

  /// `f<n>`, counting on from the features that remain, skipping any id in use.
  /** @param {Feature[]} kept */
  function newId(kept) {
    const used = new Set(kept.map((feature) => feature.id));
    let number = kept.length + 1;
    while (used.has(`f${number}`)) {
      number += 1;
    }
    return `f${number}`;
  }

  /// Building on top of a rolled-back part discards what was rolled back: replay
  /// only ever runs a prefix, so a hidden tail cannot sit in front of a live
  /// feature. Deleting from the end keeps every delete free of dependants.
  /** @param {DocState} state */
  function dropRolledBackTail(state) {
    const kept = state.features.slice(0, state.rollbackIndex);
    const deletes = state.features
      .slice(kept.length)
      .reverse()
      .map((feature) => ({ op: /** @type {const} */ ("delete"), id: feature.id }));
    return { deletes, kept };
  }

  /// The newest feature that is not a sketch: what a new extrude fuses into. A
  /// sketch makes no solid, and searching back from the sketch instead would
  /// name a solid that later features have already consumed.
  // A plane, an axis and a point build no solid either.
  const NOT_SOLIDS = ["sketch", "plane", "axis", "point"];

  /** @param {Feature[]} features */
  function lastSolidId(features) {
    return features.findLast((feature) => !NOT_SOLIDS.includes(feature.type))?.id ?? null;
  }

  const NUMBER = EDITS_NUMBER;

  /// What a parameter box holds, as the document stores it: a number, or an
  /// "=expression" over the other parameters. A bare expression such as
  /// "width * 2" is taken as one, so the "=" is optional to type.
  /** @param {unknown} text */
  function parameterValue(text) {
    const trimmed = String(text).trim();
    if (!trimmed || trimmed === "=") {
      fail("a parameter needs a number or an expression");
    }
    if (NUMBER.test(trimmed)) {
      return Number(trimmed);
    }
    return trimmed.startsWith("=") ? trimmed : `=${trimmed}`;
  }

  /** @type {{ [K in Gesture["type"]]: (state: DocState, message: Extract<Gesture, { type: K }>) => Edit[] }} */
  const RULES = {
    /// Sets a named parameter, or removes it when `value` is null. `value` is
    /// what was typed: a number, or an expression with or without its "=".
    set_parameter(_state, message) {
      require_(message, "name");
      if (!EDITS_PARAMETER_NAME.test(message.name)) {
        fail(
          "a parameter name is letters, digits and underscores, and does not start with a digit",
        );
      }
      if (message.value === null) {
        return [{ op: "set_parameter", name: message.name, value: null }];
      }
      require_(message, "value");
      return [
        {
          op: "set_parameter",
          name: message.name,
          value: typeof message.value === "number" ? message.value : parameterValue(message.value),
        },
      ];
    },

    /// Names, colours, finishes or groups one body. Only the fields given change. Showing and
    /// hiding is view state, sent as the daemon's set_visibility instead.
    set_body(_state, message) {
      require_(message, "id");
      /** @type {Extract<Edit, { op: "set_body" }>} */
      const edit = { op: "set_body", id: message.id };
      for (const name of /** @type {const} */ (["name", "color", "material", "group"])) {
        if (name in message) {
          edit[name] = message[name];
        }
      }
      if (Object.keys(edit).length === 2) {
        fail("set_body needs name, color, material or group");
      }
      return [edit];
    },

    // Group gestures. A group is a path: "Arm/Upper" is Upper inside Arm. Each
    // gesture is one batch of edits, so it is one undo step. `bodies` is
    // [{id, group}] for every body, and `groups` is the document's saved groups,
    // the ones that last while empty.

    /// Renames the group `from` to the path `to`, its subgroups with it.
    /// Renaming onto an existing group merges the two.
    rename_group(_state, message) {
      require_(message, "from", "to", "bodies", "groups");
      const to = groupPath(message.to);
      /** @param {string} group */
      const moved = (group) =>
        isUnder(group, message.from) ? to + group.slice(message.from.length) : group;
      /** @type {Edit[]} */
      const edits = message.bodies.flatMap(({ id, group }) =>
        typeof group === "string" && isUnder(group, message.from)
          ? [{ op: "set_body", id, group: moved(group) }]
          : [],
      );
      const groups = unique(message.groups.map(moved));
      if (!sameList(groups, message.groups)) {
        edits.push({ op: "set_groups", groups });
      }
      if (edits.length === 0) {
        fail(`rename_group found nothing in ${message.from}`);
      }
      return edits;
    },

    /// Makes the group `path`, saved so it lasts while empty, and moves the
    /// bodies `ids` (perhaps none) into it.
    new_group(_state, message) {
      require_(message, "path", "groups");
      const path = groupPath(message.path);
      /** @type {Edit[]} */
      const edits = message.groups.includes(path)
        ? []
        : [{ op: "set_groups", groups: [...message.groups, path] }];
      for (const id of message.ids || []) {
        edits.push({ op: "set_body", id, group: path });
      }
      if (edits.length === 0) {
        fail(`the group ${path} already exists`);
      }
      return edits;
    },

    /// Deletes the group `path` and its subgroups. Their bodies move up into
    /// the group above, or out of any group. The group above is saved, so it
    /// does not vanish when this was all it held.
    delete_group(_state, message) {
      require_(message, "path", "bodies", "groups");
      const parent = message.path.includes("/")
        ? message.path.slice(0, message.path.lastIndexOf("/"))
        : null;
      /** @type {Edit[]} */
      const edits = message.bodies
        .filter((body) => isUnder(body.group, message.path))
        .map((body) => ({ op: "set_body", id: body.id, group: parent }));
      const groups = message.groups.filter((group) => !isUnder(group, message.path));
      if (parent && !groups.includes(parent)) {
        groups.push(parent);
      }
      if (!sameList(groups, message.groups)) {
        edits.push({ op: "set_groups", groups });
      }
      return edits;
    },

    /// Moves bodies into a group, a new one or an existing one, or out of any
    /// group with `group: null`: what a drop in the tree does. One set_body per
    /// body, sent as one batch, so a drop is one undo step.
    move_to_group(_state, message) {
      require_(message, "ids", "group");
      if (!(Array.isArray(message.ids) && message.ids.length > 0)) {
        fail("move_to_group needs the ids of the bodies to move");
      }
      const group = message.group === null ? null : groupPath(message.group);
      return message.ids.map((id) => ({ op: "set_body", id, group }));
    },

    set_rollback(state, message) {
      require_(message, "index");
      if (!Number.isInteger(message.index)) {
        fail("'index' must be an integer");
      }
      return [
        { op: "set_rollback", index: Math.max(0, Math.min(message.index, state.features.length)) },
      ];
    },

    extrude_face(state, message) {
      // `face` is a selector the engine made from the pick (resolve_selection).
      // Without one, the face is named by where it was clicked.
      require_(message, "distance");
      if (!message.face) {
        require_(message, "point", "normal");
      }
      const { deletes, kept } = dropRolledBackTail(state);
      const last = kept.at(-1);
      if (!last) {
        return fail("there is no part to push or pull yet");
      }
      const feature = {
        id: newId(kept),
        type: "extrude_face",
        base: last.id,
        face: message.face || {
          from: "part",
          select: [
            { op: "faces" },
            { op: "nearest_to", point: message.point, normal: message.normal },
          ],
        },
        distance: message.distance,
      };
      return [...deletes, { op: "insert", feature }];
    },

    add_sketch(state, message) {
      require_(message, "plane");
      // A drawing of entities, or one polygon.
      if (!(message.entities || message.polygon)) {
        fail("add_sketch needs entities or polygon");
      }
      const { deletes, kept } = dropRolledBackTail(state);
      const shape = message.entities
        ? { entities: message.entities, constraints: message.constraints || [] }
        : { polygon: message.polygon };
      const feature = { id: newId(kept), type: "sketch", plane: message.plane, ...shape };
      return [...deletes, { op: "insert", feature }];
    },

    /// `profiles` names regions picked from sketches: [{sketch, bounded_by, inside?}].
    /// `profile` is the older form, one sketch extruded whole.
    extrude_sketch(state, message) {
      require_(message, "distance");
      if (!(message.profile || message.profiles)) {
        fail("extrude_sketch needs profile or profiles");
      }
      const { deletes, kept } = dropRolledBackTail(state);
      const named = message.profiles
        ? message.profiles.map((profile) => profile.sketch)
        : [message.profile];
      for (const id of named) {
        if (!kept.some((other) => other.id === id && other.type === "sketch")) {
          fail(`unknown sketch id '${id}'`);
        }
      }
      /** @type {Feature} */
      const feature = { id: newId(kept), type: "extrude", distance: message.distance };
      if (message.profiles) {
        feature.profiles = message.profiles;
      } else {
        feature.profile = message.profile;
      }
      const base = lastSolidId(kept);
      if (base !== null) {
        feature.base = base;
      }
      return [...deletes, { op: "insert", feature }];
    },

    /// A finished feature from a tool panel (fillet, chamfer, shell, hole and so
    /// on), without its id. The panel already named its `base`.
    add_feature(state, message) {
      require_(message, "feature");
      if (!message.feature.type) {
        fail("add_feature needs a feature with a type");
      }
      const { deletes, kept } = dropRolledBackTail(state);
      // A construct feature or a primitive needs no part: either can come first.
      if (
        !(kept.length > 0 || ["plane", "axis", "point", "primitive"].includes(message.feature.type))
      ) {
        fail("there is no part yet");
      }
      return [...deletes, { op: "insert", feature: { ...message.feature, id: newId(kept) } }];
    },

    update_sketch(state, message) {
      require_(message, "id", "polygon");
      const current = state.features.find((feature) => feature.id === message.id);
      if (current?.type !== "sketch") {
        fail(`no sketch with id '${message.id}'`);
      }
      // A sketch carries exactly one of rect, polygon and circle. Dragging a
      // corner turns any of them into a polygon.
      const { rect, circle, ...rest } = current;
      return [{ op: "update", id: message.id, feature: { ...rest, polygon: message.polygon } }];
    },

    /// Redrawing an entity sketch: new entities and constraints, same plane and id.
    update_sketch_entities(state, message) {
      require_(message, "id", "entities");
      const current = state.features.find((feature) => feature.id === message.id);
      if (current?.type !== "sketch") {
        fail(`no sketch with id '${message.id}'`);
      }
      const { rect, circle, polygon, entities, constraints, ...rest } = current;
      return [
        {
          op: "update",
          id: message.id,
          feature: { ...rest, entities: message.entities, constraints: message.constraints || [] },
        },
      ];
    },

    update_feature(_state, message) {
      require_(message, "id", "feature");
      return [{ op: "update", id: message.id, feature: message.feature }];
    },

    new_document(state) {
      const deletes = state.features
        .slice()
        .reverse()
        .map((feature) => ({ op: /** @type {const} */ ("delete"), id: feature.id }));
      return [...deletes, { op: "set_rollback", index: 0 }];
    },
  };

  /// The edits for one gesture. `state` is {features, rollbackIndex}: the
  /// document as the viewer last loaded it. Throws an Error with the reason
  /// when the gesture makes no sense against that state.
  /**
   * @param {DocState} state
   * @param {{ type: string, [field: string]: unknown }} message
   * @returns {Edit[]}
   */
  function editsFor(state, message) {
    if (!GESTURES.includes(message.type)) {
      fail(`unknown viewer command '${message.type}'`);
    }
    // The message comes from another process, so it is read as the gesture its
    // type names and each rule checks the fields it needs. TypeScript cannot
    // pair a rule with its gesture through the lookup, so the rule is read as
    // one that takes any gesture.
    const gesture = /** @type {Gesture} */ (message);
    const rule = /** @type {(state: DocState, message: Gesture) => Edit[]} */ (RULES[gesture.type]);
    return rule(state, gesture);
  }

  const api = { editsFor, GESTURES, parameterValue };
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  } else {
    root.ViewerEdits = api;
  }
})(globalThis);
