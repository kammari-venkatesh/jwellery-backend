import { Inventory } from '../../models/Inventory.js';
import { commerceConflict } from './storage.js';

const changes = {
  reserve: (quantity) => ({ availableStock: -quantity, reservedStock: quantity }),
  release: (quantity) => ({ availableStock: quantity, reservedStock: -quantity }),
  commit: (quantity) => ({ reservedStock: -quantity }),
};

async function moveInventory(lines, action, at, session) {
  // Consistent ordering reduces contention when transactions overlap on several variants.
  const ordered = [...lines].sort((left, right) =>
    left.variantId < right.variantId ? -1 : Number(left.variantId > right.variantId),
  );
  for (const { quantity, variantRef } of ordered) {
    const debit = action === 'reserve' ? 'availableStock' : 'reservedStock';
    const filter = { variantId: variantRef, [debit]: { $gte: quantity } };
    if (action === 'reserve') filter.reservedStock = { $lte: Number.MAX_SAFE_INTEGER - quantity };
    if (action === 'release') filter.availableStock = { $lte: Number.MAX_SAFE_INTEGER - quantity };
    const result = await Inventory.collection.updateOne(
      filter,
      {
        $inc: changes[action](quantity),
        $set: { updatedAt: at },
      },
      { session },
    );
    if (result.matchedCount !== 1) {
      throw commerceConflict(
        action === 'reserve'
          ? 'Stock changed. Request a new quote'
          : 'Reservation balance requires reconciliation',
      );
    }
  }
}

export function reserveInventory(lines, at, session) {
  return moveInventory(lines, 'reserve', at, session);
}

export async function settleReservation(order, action, at, session) {
  if (order.reservation.state !== 'held') return false;
  if (action === 'commit' && order.reservation.expiresAt <= at) {
    throw commerceConflict('The stock reservation has expired');
  }
  await moveInventory(order.lines, action, at, session);
  order.reservation.state = action === 'commit' ? 'committed' : 'released';
  order.reservation.changedAt = at;
  return true;
}
