/** Money as the board writes it: $1,200, and -$400 below zero. */
export const money = (n) => `${n < 0 ? '-' : ''}$${Math.abs(Math.round(n || 0)).toLocaleString()}`;

/** The same, signed either way, for a wager won or lost: +$1,200, -$1,200. */
export const signedMoney = (n) => `${n < 0 ? '-' : '+'}$${Math.abs(Math.round(n || 0)).toLocaleString()}`;
