// Hand-written validator covering only the JSON Schema subset used by the
// capability registry: required / type / enum / array items. Kept
// dependency-free on purpose.
export function validateCapabilityInput(schema = {}, input) {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return ["input must be an object"];
  }
  const errors = [];
  for (const field of schema.required ?? []) {
    if (input[field] === undefined) {
      errors.push(`missing required field "${field}"`);
    }
  }
  for (const [field, spec] of Object.entries(schema.properties ?? {})) {
    if (input[field] !== undefined) {
      errors.push(...checkValue(field, input[field], spec));
    }
  }
  return errors;
}

function checkValue(label, value, spec) {
  const errors = [];
  if (spec.type === "string" && typeof value !== "string") {
    errors.push(`field "${label}" must be a string`);
  } else if (spec.type === "number" && (typeof value !== "number" || Number.isNaN(value))) {
    errors.push(`field "${label}" must be a number`);
  } else if (spec.type === "boolean" && typeof value !== "boolean") {
    errors.push(`field "${label}" must be a boolean`);
  } else if (spec.type === "array") {
    if (!Array.isArray(value)) {
      errors.push(`field "${label}" must be an array`);
    } else if (spec.items) {
      for (const [index, item] of value.entries()) {
        errors.push(...checkValue(`${label}[${index}]`, item, spec.items));
      }
    }
  } else if (spec.type === "object" && (typeof value !== "object" || value === null || Array.isArray(value))) {
    errors.push(`field "${label}" must be an object`);
  }
  if (spec.enum && !spec.enum.includes(value)) {
    errors.push(`field "${label}" must be one of: ${spec.enum.join(", ")}`);
  }
  return errors;
}
