import { limits } from '../../validation/commerce.js';

export function commerceLineDetails(lines) {
  // Public checkout and account views need a quantity within the supported bag range.
  // Raw inventory balances stay inside the validation service and administrator inventory APIs.
  return lines.map((line) => ({
    ...line,
    availableQuantity: Math.min(limits.lineQuantity, line.availableQuantity),
  }));
}
