/** The value of a call the case expects to give one (a missing value fails the test). */
export const must = <T>(value: T | null | undefined): T => {
  if (value === null || value === undefined) throw new Error('expected a value');
  return value;
};
