// Monotonic shared post-answer pause core (no Preact/signal imports so Home stays lean).
export let answeredUntil = 0;
export const setAnswerGuardUntil = (u: number): void => { answeredUntil = u; };
export const isAnswerGuarded = (): boolean => answeredUntil > performance.now();
