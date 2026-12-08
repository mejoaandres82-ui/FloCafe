/**
 * Upstream FloCafe extension source.
 *
 * Intended location: main/services/integrations/supply-postings.ts
 * This file is a reproducible source artifact in Koffein. It is not loaded by
 * the pinned FloCafe submodule until the extension is applied upstream.
 */
import { getCurrencyMinorUnitFactor } from '../../countries';
import { getDatabase, now, withTxn } from '../../db';
import { getTenantCurrency } from '../../routes/bills';
import { recordAudit } from '../audit-log';
import { getSupply, recordSupplyMovement, SupplyServiceError } from '../supplies';
import { IntegrationError } from './errors';
import { objectInput, textInput } from './input';
import { requestFingerprint } from './idempotency';
import { convertQuantity } from '../units';
import type { WriteContext } from './orders';

const REFERENCE_TYPE = 'integration_supply_posting';
const REASON_PREFIX = 'KOFFEIN_OS_PROCUREMENT:';

type AtomicReply = {
  status: number;
  body: unknown;
  replayed: boolean;
};

function nonNegativeMinor(value: unknown, field: string): number {
  if (!Number.isSafeInteger(value) || Number(value) < 0) {
    throw new IntegrationError(
      400,
      'invalid_request',
      field + ' must be a non-negative safe integer',
    );
  }
  return Number(value);
}

function finiteQuantity(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value === 0) {
    throw new IntegrationError(400, 'invalid_request', 'quantity must be a finite non-zero number');
  }
  return value;
}

function rethrowSupplyServiceError(error: unknown): never {
  if (error instanceof SupplyServiceError) {
    const code = error.diagnosticCode ? 'supply_' + error.diagnosticCode : 'supply_not_found';
    throw new IntegrationError(error.statusCode, code, error.message);
  }
  throw error;
}

function publicMovement(movement: any) {
  return {
    id: movement.id,
    supply_id: movement.supply_id,
    movement_type: movement.movement_type,
    quantity_delta: movement.quantity_delta,
    unit: movement.unit,
    stock_after: movement.stock_after,
    unit_cost: movement.unit_cost,
    total_cost: movement.total_cost,
    unit_cost_after: movement.unit_cost_after,
    reason: movement.reason,
    reference_type: movement.reference_type,
    reference_id: movement.reference_id,
    created_at: movement.created_at,
  };
}

/**
 * Atomically claims the external event, writes the stock movement, records
 * audit evidence and persists the exact replay response in one SQLite txn.
 *
 * The key is scoped to external_system rather than api_key_id, so key rotation
 * does not create a second movement. The unique supply_movements reference
 * index is a second invariant independent of this response cache.
 */
export function postSupplyMovement(
  context: WriteContext,
  supplyId: string,
  body: unknown,
): AtomicReply {
  const input = objectInput(body, [
    'movement_type',
    'quantity',
    'unit',
    'currency',
    'total_cost_minor',
    'credit_total_minor',
  ]);
  const movementType = textInput(input.movement_type, 'movement_type', 20);
  const quantity = finiteQuantity(input.quantity);
  const unit = textInput(input.unit, 'unit', 16).toLowerCase();
  const currency = textInput(input.currency, 'currency', 3).toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) {
    throw new IntegrationError(400, 'invalid_request', 'currency must be a three-letter code');
  }
  let totalCostMinor: number | null = null;
  let creditTotalMinor: number | null = null;
  if (movementType === 'receive') {
    if (quantity <= 0) {
      throw new IntegrationError(400, 'invalid_request', 'receive quantity must be positive');
    }
    totalCostMinor = nonNegativeMinor(input.total_cost_minor, 'total_cost_minor');
    if (input.credit_total_minor !== undefined) {
      throw new IntegrationError(
        400,
        'unknown_field',
        'credit_total_minor is not valid for receive movements',
      );
    }
  } else if (movementType === 'adjustment') {
    if (quantity >= 0) {
      throw new IntegrationError(
        400,
        'invalid_request',
        'integration adjustments must be negative supplier returns',
      );
    }
    creditTotalMinor = nonNegativeMinor(input.credit_total_minor, 'credit_total_minor');
    if (input.total_cost_minor !== undefined) {
      throw new IntegrationError(
        400,
        'unknown_field',
        'total_cost_minor is not valid for adjustment movements',
      );
    }
  } else {
    throw new IntegrationError(
      400,
      'invalid_request',
      'movement_type must be receive or adjustment',
    );
  }

  const idempotencyKey = context.idempotencyKey;
  const externalSystem = context.key.externalSystem;
  const referenceId = externalSystem + ':' + idempotencyKey;
  const requestHash = requestFingerprint(context.req.method, context.req.path, context.req.body);
  const reason = REASON_PREFIX + idempotencyKey;
  const db = getDatabase();

  return withTxn(() => {
    // This INSERT is deliberately the first write in the transaction. SQLite's
    // unique key serializes concurrent claims across separate app processes.
    const claim = db
      .prepare(`
      INSERT OR IGNORE INTO integration_supply_postings
        (external_system, idempotency_key, request_hash, api_key_id, created_at)
      VALUES (?, ?, ?, ?, ?)
    `)
      .run(externalSystem, idempotencyKey, requestHash, context.key.id, now());

    if (claim.changes === 0) {
      const prior = db
        .prepare(`
        SELECT request_hash, movement_id, response_json
        FROM integration_supply_postings
        WHERE external_system = ? AND idempotency_key = ?
      `)
        .get(externalSystem, idempotencyKey) as
        | {
            request_hash: string;
            movement_id: number | null;
            response_json: string | null;
          }
        | undefined;
      if (!prior) {
        throw new IntegrationError(
          409,
          'outcome_unknown',
          'The prior supply posting claim could not be read',
        );
      }
      if (prior.request_hash !== requestHash) {
        throw new IntegrationError(
          409,
          'idempotency_conflict',
          'This event key was already used for a different supply movement',
        );
      }
      if (prior.movement_id === null || prior.response_json === null) {
        throw new IntegrationError(
          409,
          'outcome_unknown',
          'The durable posting record is incomplete; reconcile the supply ledger before retrying',
        );
      }
      return {
        status: 201,
        body: JSON.parse(prior.response_json),
        replayed: true,
      };
    }

    // Replays must return the original committed result even if a tenant's
    // currency settings or the supply's base unit changed after that commit.
    // Validate mutable business context only for a newly claimed event.
    const tenantCurrency = getTenantCurrency();
    if (currency !== tenantCurrency) {
      throw new IntegrationError(
        422,
        'currency_mismatch',
        'Movement currency differs from the POS tenant currency',
        {
          expected_currency: tenantCurrency,
          supplied_currency: currency,
        },
      );
    }

    let supply;
    try {
      supply = getSupply(db, supplyId);
    } catch (error) {
      rethrowSupplyServiceError(error);
    }
    const supplyBaseUnit = String(supply.base_unit ?? '')
      .trim()
      .toLowerCase();
    if (unit !== supplyBaseUnit) {
      throw new IntegrationError(
        422,
        'supply_unit_mismatch',
        'Movement unit must match the supply base unit; implicit conversion is not allowed',
        {
          expected_unit: supply.base_unit,
          supplied_unit: unit,
        },
      );
    }

    if (movementType === 'adjustment') {
      const returnQuantity = Math.abs(convertQuantity(quantity, unit, supply.base_unit));
      const availableQuantity = Number(supply.stock_quantity);
      if (returnQuantity > availableQuantity) {
        throw new IntegrationError(
          409,
          'insufficient_supply_stock',
          'Supplier return quantity exceeds the available supply stock',
          {
            available_quantity: availableQuantity,
            return_quantity: returnQuantity,
            unit: supply.base_unit,
          },
        );
      }
    }

    let totalCost: number | undefined;
    if (totalCostMinor !== null) {
      const factor = getCurrencyMinorUnitFactor(currency);
      if (!Number.isSafeInteger(factor) || factor < 1) {
        throw new IntegrationError(
          422,
          'currency_precision_unknown',
          'The POS currency minor-unit factor is unavailable',
        );
      }
      totalCost = totalCostMinor / factor;
    }

    let movement;
    try {
      movement = recordSupplyMovement(db, {
        supplyId,
        movementType: movementType as 'receive' | 'adjustment',
        quantity,
        unit,
        ...(totalCost !== undefined ? { totalCost } : {}),
        reason,
        actorUserId: context.userId,
        referenceType: REFERENCE_TYPE,
        referenceId,
      });
    } catch (error) {
      rethrowSupplyServiceError(error);
    }
    if (!movement) {
      throw new IntegrationError(
        500,
        'supply_movement_missing',
        'FloCafe did not return the inserted supply movement',
      );
    }

    const responseBody = { movement: publicMovement(movement) };
    recordAudit({
      action: 'supply.integration_movement_posted',
      entityId: supplyId,
      entityName: movement.supply_name ?? undefined,
      amount: movement.total_cost ?? undefined,
      details: {
        external_system: externalSystem,
        api_key_id: context.key.id,
        idempotency_key: idempotencyKey,
        movement_id: movement.id,
        movement_type: movementType,
        quantity_delta: movement.quantity_delta,
        unit: movement.unit,
        currency,
        total_cost_minor: totalCostMinor,
        credit_total_minor: creditTotalMinor,
      },
    });

    const saved = db
      .prepare(`
      UPDATE integration_supply_postings
      SET movement_id = ?, response_json = ?
      WHERE external_system = ? AND idempotency_key = ?
        AND request_hash = ? AND movement_id IS NULL
    `)
      .run(movement.id, JSON.stringify(responseBody), externalSystem, idempotencyKey, requestHash);
    if (saved.changes !== 1) {
      throw new IntegrationError(
        500,
        'supply_posting_commit_failed',
        'The durable supply posting result could not be stored',
      );
    }

    return { status: 201, body: responseBody, replayed: false };
  });
}
