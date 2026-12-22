// Whether a value the store hands a record holds named fields: a plain object, which JSON's null and arrays are not. Each record reads a stored value
// through this before it reads a field of it.
export function isPlainObject(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
//# sourceMappingURL=plainObject.js.map