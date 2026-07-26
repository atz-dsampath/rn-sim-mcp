/**
 * TOON (Token-Oriented Object Notation) encoder.
 *
 * Tool results are the single largest token cost in an agent session, and JSON spends most of its
 * budget re-printing the same field names on every row. TOON declares the field names once per
 * collection, which is roughly a 40% saving on the tabular payloads this server returns.
 *
 * This implements the tabular subset the tools here actually emit: scalars, nested objects, uniform
 * object arrays, and scalar arrays. Internal logic stays on plain objects; conversion happens once at
 * the output boundary.
 */

const AMBIGUOUS_SCALAR = /^(true|false|null|-?\d)/i;
const NEEDS_QUOTING = /[",:[\]{}]|^\s|\s$/;

function encodeScalar(value) {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'boolean' || typeof value === 'number') return String(value);

  const text = String(value);
  const mustQuote = text === '' || NEEDS_QUOTING.test(text) || AMBIGUOUS_SCALAR.test(text) || text.includes('\n');
  if (!mustQuote) return text;

  return `"${text.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')}"`;
}

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * A uniform array is one where every element is an object with the same keys in the same order, which
 * is the only shape that can share a single header row.
 */
function uniformFields(array) {
  if (!array.length || !array.every(isPlainObject)) return null;
  const fields = Object.keys(array[0]);
  if (!fields.length) return null;

  const signature = fields.join('\u0000');
  const allMatch = array.every((item) => Object.keys(item).join('\u0000') === signature);
  if (!allMatch) return null;

  // A nested value cannot live in a table cell, so fall back to the expanded form.
  const flat = array.every((item) => fields.every((field) => !isPlainObject(item[field]) && !Array.isArray(item[field])));
  return flat ? fields : null;
}

function encodeArray(key, array, indent) {
  const pad = ' '.repeat(indent);
  const inner = ' '.repeat(indent + 2);

  if (!array.length) return [`${pad}${key}[0]:`];

  const fields = uniformFields(array);
  if (fields) {
    const lines = [`${pad}${key}[${array.length}]{${fields.join(',')}}:`];
    for (const item of array) {
      lines.push(`${inner}${fields.map((field) => encodeScalar(item[field])).join(',')}`);
    }
    return lines;
  }

  if (array.every((item) => !isPlainObject(item) && !Array.isArray(item))) {
    return [`${pad}${key}[${array.length}]:`, ...array.map((item) => `${inner}${encodeScalar(item)}`)];
  }

  const lines = [`${pad}${key}[${array.length}]:`];
  for (const item of array) {
    lines.push(...encodeValue('-', item, indent + 2));
  }
  return lines;
}

function encodeValue(key, value, indent) {
  const pad = ' '.repeat(indent);

  if (Array.isArray(value)) return encodeArray(key, value, indent);

  if (isPlainObject(value)) {
    const entries = Object.entries(value);
    if (!entries.length) return [`${pad}${key}:`];
    const lines = [`${pad}${key}:`];
    for (const [childKey, childValue] of entries) {
      lines.push(...encodeValue(childKey, childValue, indent + 2));
    }
    return lines;
  }

  return [`${pad}${key}: ${encodeScalar(value)}`];
}

export function toToon(payload) {
  if (!isPlainObject(payload)) return encodeValue('value', payload, 0).join('\n');
  return Object.entries(payload)
    .flatMap(([key, value]) => encodeValue(key, value, 0))
    .join('\n');
}
