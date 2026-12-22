/* The form a noun takes beside a count in a sentence the library prints: the singular at one and the plural at every other count, zero among them. A
 * sentence whose noun follows its count takes `counted`, and one with words between the count and its noun takes `nounFor`.
 */
/**
 * The form a noun takes beside a count: the singular at one and the plural at every other count, zero among them.
 * @param count - The count the noun stands beside.
 * @param singular - The noun's singular.
 * @param plural - The noun's plural, the singular with "s" unless stated.
 * @returns The noun in the form its count takes.
 */
export function nounFor(count, singular, plural = `${singular}s`) {
    return count === 1
        ? singular
        : plural;
}
/**
 * A count, a space and its noun in the form the count takes, as "1 segment" and "3 segments".
 * @param count - The count.
 * @param singular - The noun's singular.
 * @param plural - The noun's plural, the singular with "s" unless stated.
 * @returns The count and its noun.
 */
export function counted(count, singular, plural) {
    return `${count} ${nounFor(count, singular, plural)}`;
}
//# sourceMappingURL=counted.js.map