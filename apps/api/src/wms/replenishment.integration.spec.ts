import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'crypto';
import request from 'supertest';
import { AppModule } from '../app.module';
import { DatabaseService } from '../db/database.service';
import { assertDisposableTestDatabaseUrl } from '../db/disposable-database-url';
import { SYNTHETIC } from '../db/ids';

describe('pick cell replenishment', () => {
  let app: INestApplication;
  let db: DatabaseService;

  beforeAll(async () => {
    assertDisposableTestDatabaseUrl(process.env.DATABASE_URL);

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    await app.init();
    db = app.get(DatabaseService);
  });

  beforeEach(async () => {
    await db.resetSyntheticState();
  });

  afterAll(async () => {
    if (app) {
      await app.close();
    }
  });

  async function setBalance(locationId: string, qty: number): Promise<void> {
    await db.query(
      `INSERT INTO stock_balances (sku_id, location_id, qty)
       VALUES ($1, $2, $3)
       ON CONFLICT (sku_id, location_id) DO UPDATE SET qty = EXCLUDED.qty`,
      [SYNTHETIC.skuId, locationId, qty],
    );
  }

  async function setLot(
    locationId: string,
    lotCode: string,
    qty: number,
    quality: 'good' | 'hold' | 'quarantine' = 'good',
    expiresOn = '2027-01-01',
  ): Promise<void> {
    await db.query(
      `INSERT INTO stock_lots (id, sku_id, location_id, lot_code, expires_on, quality, qty)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (sku_id, location_id, lot_code, quality)
       DO UPDATE SET qty = EXCLUDED.qty, expires_on = EXCLUDED.expires_on`,
      [randomUUID(), SYNTHETIC.skuId, locationId, lotCode, expiresOn, quality, qty],
    );
  }

  async function setRule(
    mode: 'below_min' | 'order_deficit' | 'manual',
    sourceStrategy: 'lot_expiry' | 'proximity' | 'fixed_priority' = 'fixed_priority',
  ): Promise<void> {
    await db.query(
      `UPDATE sku_replenishment_rules
       SET mode = $2, min_qty = $3, target_qty = $4, source_strategy = $5
       WHERE sku_id = $1`,
      [
        SYNTHETIC.skuId,
        mode,
        mode === 'below_min' ? SYNTHETIC.replenishmentMinQty : null,
        SYNTHETIC.replenishmentTargetQty,
        sourceStrategy,
      ],
    );
  }

  async function qtyAt(locationId: string): Promise<number> {
    const result = await db.query<{ qty: number }>(
      `SELECT qty FROM stock_balances WHERE sku_id = $1 AND location_id = $2`,
      [SYNTHETIC.skuId, locationId],
    );
    return result.rows[0] ? Number(result.rows[0].qty) : 0;
  }

  async function movementCount(): Promise<number> {
    const result = await db.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM operations WHERE type IN ('replenish', 'replenish_reverse')`,
    );
    return Number(result.rows[0]?.count ?? 0);
  }

  async function taskCount(): Promise<number> {
    const result = await db.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM replenishment_tasks`,
    );
    return Number(result.rows[0]?.count ?? 0);
  }

  async function seedBelowMinSuccess(): Promise<void> {
    await setRule('below_min');
    await setBalance(SYNTHETIC.pickLocationAId, 2);
    await setBalance(SYNTHETIC.storageLocationId, 7);
    await db.query(
      `INSERT INTO replenishment_tasks (
         id, command_id, sku_id, mode, order_id, qty, source_location_id, target_location_id,
         status, exception_code, exception_message, result
       ) VALUES ($1, $2, $3, 'below_min', NULL, 1, $4, $5, 'open', NULL, NULL, '{}'::jsonb)`,
      [
        randomUUID(),
        'seed-open-assignment',
        SYNTHETIC.skuId,
        SYNTHETIC.storageLocationId,
        SYNTHETIC.pickLocationAId,
      ],
    );
  }

  async function snapshotAccounting(): Promise<{
    balances: Array<{ location_id: string; qty: number }>;
    lots: Array<{ location_id: string; lot_code: string; quality: string; qty: number }>;
    reservations: Array<{
      id: string;
      order_id: string;
      location_id: string;
      qty: number;
      status: string;
    }>;
    stockReservations: Array<{
      id: string;
      command_id: string;
      order_id: string;
      qty: number;
      status: string;
    }>;
    movements: Array<{ id: string; command_id: string; type: string; qty: number }>;
  }> {
    const balances = await db.query<{ location_id: string; qty: number }>(
      `SELECT location_id, qty FROM stock_balances WHERE sku_id = $1 ORDER BY location_id`,
      [SYNTHETIC.skuId],
    );
    const lots = await db.query<{
      location_id: string;
      lot_code: string;
      quality: string;
      qty: number;
    }>(
      `SELECT location_id, lot_code, quality, qty
       FROM stock_lots WHERE sku_id = $1
       ORDER BY location_id, lot_code, quality`,
      [SYNTHETIC.skuId],
    );
    const reservations = await db.query<{
      id: string;
      order_id: string;
      location_id: string;
      qty: number;
      status: string;
    }>(
      `SELECT id, order_id, location_id, qty, status
       FROM pick_reservations WHERE sku_id = $1
       ORDER BY id`,
      [SYNTHETIC.skuId],
    );
    const stockReservations = await db.query<{
      id: string;
      command_id: string;
      order_id: string;
      qty: number;
      status: string;
    }>(
      `SELECT id, command_id, order_id, qty, status
       FROM stock_reservations WHERE sku_id = $1
       ORDER BY id`,
      [SYNTHETIC.skuId],
    );
    const movements = await db.query<{ id: string; command_id: string; type: string; qty: number }>(
      `SELECT id, command_id, type, qty
       FROM operations
       WHERE type IN ('replenish', 'replenish_reverse')
       ORDER BY created_at ASC, id ASC`,
    );
    return {
      balances: balances.rows.map((row) => ({ location_id: row.location_id, qty: Number(row.qty) })),
      lots: lots.rows.map((row) => ({
        location_id: row.location_id,
        lot_code: row.lot_code,
        quality: row.quality,
        qty: Number(row.qty),
      })),
      reservations: reservations.rows.map((row) => ({
        id: row.id,
        order_id: row.order_id,
        location_id: row.location_id,
        qty: Number(row.qty),
        status: row.status,
      })),
      stockReservations: stockReservations.rows.map((row) => ({
        id: row.id,
        command_id: row.command_id,
        order_id: row.order_id,
        qty: Number(row.qty),
        status: row.status,
      })),
      movements: movements.rows.map((row) => ({
        id: row.id,
        command_id: row.command_id,
        type: row.type,
        qty: Number(row.qty),
      })),
    };
  }

  async function seedPostedPickTen(commandPrefix: string): Promise<{ taskId: string; reverseQty: number }> {
    await setRule('below_min');
    await setBalance(SYNTHETIC.pickLocationAId, 2);
    await setBalance(SYNTHETIC.storageLocationId, 8);
    await setLot(SYNTHETIC.storageLocationId, 'LOT-REV', 8);

    const created = await request(app.getHttpServer())
      .post('/replenishments')
      .send({ commandId: `${commandPrefix}-create` })
      .expect(201);
    expect(created.body.qty).toBe(8);
    expect(created.body.targetLocationCode).toBe(SYNTHETIC.pickLocationACode);

    const confirmed = await request(app.getHttpServer())
      .post(`/replenishments/${created.body.taskId}/confirm`)
      .send({ commandId: `${commandPrefix}-confirm` })
      .expect(201);
    expect(confirmed.body.status).toBe('completed');
    expect(await qtyAt(SYNTHETIC.pickLocationAId)).toBe(10);
    expect(await qtyAt(SYNTHETIC.storageLocationId)).toBe(0);
    return { taskId: created.body.taskId, reverseQty: 8 };
  }

  async function setRequestedQty(qty: number): Promise<void> {
    await db.query(`UPDATE fbs_order_lines SET requested_qty = $2 WHERE id = $1`, [
      SYNTHETIC.fbsOrderLineId,
      qty,
    ]);
  }

  async function reserveOrder(qty: number, commandId: string) {
    await setRequestedQty(qty);
    return request(app.getHttpServer())
      .post(`/fbs-orders/${SYNTHETIC.fbsOrderId}/reserve`)
      .send({ commandId, qty })
      .expect(201);
  }

  async function insertLegacyStockReservation(qty: number, commandId: string): Promise<void> {
    await db.query(
      `INSERT INTO stock_reservations (
         id, command_id, order_id, order_line_id, sku_id, qty, operator_id, status, result
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'active', '{}'::jsonb)`,
      [
        randomUUID(),
        commandId,
        SYNTHETIC.secondOrderId,
        SYNTHETIC.secondOrderLineId,
        SYNTHETIC.skuId,
        qty,
        SYNTHETIC.operatorId,
      ],
    );
    await db.query(`UPDATE fbs_orders SET status = 'reserved' WHERE id = $1`, [SYNTHETIC.secondOrderId]);
    await db.query(`UPDATE fbs_order_lines SET reserved_qty = $2 WHERE id = $1`, [
      SYNTHETIC.secondOrderLineId,
      qty,
    ]);
  }

  async function waitForBlockedLock(minCount = 1): Promise<void> {
    const started = Date.now();
    while (Date.now() - started < 5000) {
      const waiting = await db.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count FROM pg_locks WHERE NOT granted`,
      );
      if (Number(waiting.rows[0]?.count ?? 0) >= minCount) {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error('operation did not wait on the stock lock');
  }

  it('creates a below-min task from free pick remainder plus open assignments', async () => {
    await seedBelowMinSuccess();

    const created = await request(app.getHttpServer())
      .post('/replenishments')
      .send({ commandId: 'cmd-below-min-create' })
      .expect(201);

    expect(created.body.qty).toBe(7);
    expect(created.body.mode).toBe('below_min');
    expect(created.body.sourceLocationCode).toBe(SYNTHETIC.storageLocationCode);
    expect(created.body.targetLocationCode).toBe(SYNTHETIC.pickLocationACode);
    expect(created.body.status).toBe('open');
  });

  it('does not create a below-min task when free remainder plus open assignments reach the threshold', async () => {
    await setRule('below_min');
    await setBalance(SYNTHETIC.pickLocationAId, 2);
    await setBalance(SYNTHETIC.storageLocationId, 10);
    await db.query(
      `INSERT INTO replenishment_tasks (
         id, command_id, sku_id, mode, order_id, qty, source_location_id, target_location_id,
         status, exception_code, exception_message, result
       ) VALUES ($1, $2, $3, 'below_min', NULL, 3, $4, $5, 'exception', 'insufficient_source', 'seed', '{}'::jsonb)`,
      [
        randomUUID(),
        'seed-open-threshold',
        SYNTHETIC.skuId,
        SYNTHETIC.storageLocationId,
        SYNTHETIC.pickLocationAId,
      ],
    );

    const response = await request(app.getHttpServer())
      .post('/replenishments')
      .send({ commandId: 'cmd-below-min-skip' })
      .expect(409);
    expect(response.body.error).toBe('replenishment_not_needed');
    expect(await taskCount()).toBe(1);
  });

  it('creates an order-deficit task without subtracting other orders assignments', async () => {
    await setRule('order_deficit');
    await setBalance(SYNTHETIC.pickLocationAId, 5);
    await setBalance(SYNTHETIC.storageLocationId, 10);
    await db.query(
      `INSERT INTO pick_reservations (id, order_id, sku_id, location_id, qty, status)
       VALUES ($1, $2, $3, $4, 3, 'active')`,
      [randomUUID(), SYNTHETIC.secondOrderId, SYNTHETIC.skuId, SYNTHETIC.pickLocationAId],
    );
    await db.query(
      `INSERT INTO replenishment_tasks (
         id, command_id, sku_id, mode, order_id, qty, source_location_id, target_location_id,
         status, exception_code, exception_message, result
       ) VALUES
         ($1, 'seed-own-order', $2, 'order_deficit', $3, 1, $4, $5, 'open', NULL, NULL, '{}'::jsonb),
         ($6, 'seed-other-order', $2, 'order_deficit', $7, 4, $4, $5, 'open', NULL, NULL, '{}'::jsonb)`,
      [
        randomUUID(),
        SYNTHETIC.skuId,
        SYNTHETIC.fbsOrderId,
        SYNTHETIC.storageLocationId,
        SYNTHETIC.pickLocationAId,
        randomUUID(),
        SYNTHETIC.secondOrderId,
      ],
    );

    const created = await request(app.getHttpServer())
      .post('/replenishments')
      .send({ commandId: 'cmd-order-deficit', orderId: SYNTHETIC.fbsOrderId })
      .expect(201);

    expect(created.body.qty).toBe(1);
    expect(created.body.mode).toBe('order_deficit');
  });

  it('creates a manual task up to the SKU target after free remainder and open assignments', async () => {
    await setRule('manual');
    await setBalance(SYNTHETIC.pickLocationAId, 2);
    await setBalance(SYNTHETIC.storageLocationId, 10);
    await db.query(
      `INSERT INTO replenishment_tasks (
         id, command_id, sku_id, mode, order_id, qty, source_location_id, target_location_id,
         status, exception_code, exception_message, result
       ) VALUES ($1, $2, $3, 'manual', NULL, 3, $4, $5, 'open', NULL, NULL, '{}'::jsonb)`,
      [
        randomUUID(),
        'seed-manual-open',
        SYNTHETIC.skuId,
        SYNTHETIC.storageLocationId,
        SYNTHETIC.pickLocationAId,
      ],
    );

    const created = await request(app.getHttpServer())
      .post('/replenishments')
      .send({ commandId: 'cmd-manual-create' })
      .expect(201);
    expect(created.body.qty).toBe(5);
    expect(created.body.mode).toBe('manual');
  });

  it('does not create two open assignments when create is repeated in parallel', async () => {
    await setRule('below_min');
    await setBalance(SYNTHETIC.pickLocationAId, 2);
    await setBalance(SYNTHETIC.storageLocationId, 20);

    const [first, second] = await Promise.all([
      request(app.getHttpServer()).post('/replenishments').send({ commandId: 'cmd-parallel-a' }),
      request(app.getHttpServer()).post('/replenishments').send({ commandId: 'cmd-parallel-b' }),
    ]);

    const statuses = [first.status, second.status].sort();
    expect(statuses).toEqual([201, 409]);
    const created = first.status === 201 ? first : second;
    expect(created.body.qty).toBe(8);
    expect(await taskCount()).toBe(1);
  });

  it('replays the same create command without a second task', async () => {
    await setRule('manual');
    await setBalance(SYNTHETIC.pickLocationAId, 2);
    await setBalance(SYNTHETIC.storageLocationId, 20);

    const payload = { commandId: 'cmd-create-replay' };
    const first = await request(app.getHttpServer()).post('/replenishments').send(payload).expect(201);
    const replay = await request(app.getHttpServer()).post('/replenishments').send(payload).expect(201);

    expect(first.body.replayed).toBe(false);
    expect(replay.body.replayed).toBe(true);
    expect(replay.body.taskId).toBe(first.body.taskId);
    expect(await taskCount()).toBe(1);
  });

  it('selects the first compatible pick cell by SKU priority', async () => {
    await setRule('manual');
    await setBalance(SYNTHETIC.pickLocationAId, 0);
    await setBalance(SYNTHETIC.pickLocationBId, 0);
    await setBalance(SYNTHETIC.storageLocationId, 20);

    const created = await request(app.getHttpServer())
      .post('/replenishments')
      .send({ commandId: 'cmd-pick-priority' })
      .expect(201);
    expect(created.body.targetLocationCode).toBe(SYNTHETIC.pickLocationACode);

    await db.query(`UPDATE locations SET active = false WHERE id = $1`, [SYNTHETIC.pickLocationAId]);
    await request(app.getHttpServer())
      .post(`/replenishments/${created.body.taskId}/cancel`)
      .send({ commandId: 'cmd-pick-priority-cancel' })
      .expect(201);

    const second = await request(app.getHttpServer())
      .post('/replenishments')
      .send({ commandId: 'cmd-pick-priority-b' })
      .expect(201);
    expect(second.body.targetLocationCode).toBe(SYNTHETIC.pickLocationBCode);
  });

  it('excludes HOLD and quarantine quantity from the selected source', async () => {
    await setRule('manual');
    await setBalance(SYNTHETIC.pickLocationAId, 0);
    await setBalance(SYNTHETIC.storageLocationId, 10);
    await setLot(SYNTHETIC.storageLocationId, 'LOT-HOLD', 10, 'hold');
    await setBalance(SYNTHETIC.holdLocationId, 10);
    await setBalance(SYNTHETIC.quarantineLocationId, 10);
    await setLot(SYNTHETIC.quarantineLocationId, 'LOT-Q', 10, 'quarantine');

    const created = await request(app.getHttpServer())
      .post('/replenishments')
      .send({ commandId: 'cmd-hold-create' })
      .expect(201);
    expect(created.body.status).toBe('exception');
    expect(created.body.exceptionCode).toBe('no_valid_source');

    const confirmed = await request(app.getHttpServer())
      .post(`/replenishments/${created.body.taskId}/confirm`)
      .send({ commandId: 'cmd-hold-confirm' })
      .expect(201);
    expect(confirmed.body.status).toBe('exception');
    expect(confirmed.body.moved).toBe(false);
    expect(await qtyAt(SYNTHETIC.storageLocationId)).toBe(10);
    expect(await qtyAt(SYNTHETIC.holdLocationId)).toBe(10);
    expect(await qtyAt(SYNTHETIC.quarantineLocationId)).toBe(10);
    expect(await movementCount()).toBe(0);
  });

  it('leaves an exception and does not move stock when the selected source is short', async () => {
    await setRule('below_min');
    await setBalance(SYNTHETIC.pickLocationAId, 2);
    await setBalance(SYNTHETIC.storageLocationId, 6);
    await setBalance(SYNTHETIC.storageLocationBId, 20);
    await setBalance(SYNTHETIC.holdLocationId, 4);

    const created = await request(app.getHttpServer())
      .post('/replenishments')
      .send({ commandId: 'cmd-short-create' })
      .expect(201);
    expect(created.body.qty).toBe(8);
    expect(created.body.sourceLocationCode).toBe(SYNTHETIC.storageLocationCode);

    const confirmed = await request(app.getHttpServer())
      .post(`/replenishments/${created.body.taskId}/confirm`)
      .send({ commandId: 'cmd-short-confirm' })
      .expect(201);

    expect(confirmed.body.status).toBe('exception');
    expect(confirmed.body.exceptionCode).toBe('insufficient_source');
    expect(confirmed.body.moved).toBe(false);
    expect(await qtyAt(SYNTHETIC.storageLocationId)).toBe(6);
    expect(await qtyAt(SYNTHETIC.storageLocationBId)).toBe(20);
    expect(await qtyAt(SYNTHETIC.pickLocationAId)).toBe(2);
    expect(await movementCount()).toBe(0);

    const current = await request(app.getHttpServer()).get('/replenishments/current').expect(200);
    const task = current.body.tasks.find((item: { id: string }) => item.id === created.body.taskId);
    expect(task.open).toBe(true);
    expect(task.status).toBe('exception');
  });

  it('leaves an exception when no allowed pick target exists', async () => {
    await setRule('manual');
    await setBalance(SYNTHETIC.storageLocationId, 20);
    await db.query(`UPDATE locations SET capacity = 3 WHERE kind = 'pick'`);

    const created = await request(app.getHttpServer())
      .post('/replenishments')
      .send({ commandId: 'cmd-no-target' })
      .expect(201);

    expect(created.body.status).toBe('exception');
    expect(created.body.exceptionCode).toBe('no_valid_target');
    expect(created.body.exceptionMessage).toMatch(/вместимостью|цели|отбора/i);

    const confirmed = await request(app.getHttpServer())
      .post(`/replenishments/${created.body.taskId}/confirm`)
      .send({ commandId: 'cmd-no-target-confirm' })
      .expect(201);
    expect(confirmed.body.moved).toBe(false);
    expect(await movementCount()).toBe(0);
    expect(await qtyAt(SYNTHETIC.storageLocationId)).toBe(20);
  });

  it('cancels an unposted task, releases the assignment and creates no movement', async () => {
    await setRule('manual');
    await setBalance(SYNTHETIC.pickLocationAId, 2);
    await setBalance(SYNTHETIC.storageLocationId, 20);

    const created = await request(app.getHttpServer())
      .post('/replenishments')
      .send({ commandId: 'cmd-cancel-create' })
      .expect(201);
    expect(created.body.qty).toBe(8);

    const cancelled = await request(app.getHttpServer())
      .post(`/replenishments/${created.body.taskId}/cancel`)
      .send({ commandId: 'cmd-cancel' })
      .expect(201);
    expect(cancelled.body.status).toBe('cancelled');
    expect(cancelled.body.moved).toBe(false);
    expect(await movementCount()).toBe(0);
    expect(await qtyAt(SYNTHETIC.storageLocationId)).toBe(20);
    expect(await qtyAt(SYNTHETIC.pickLocationAId)).toBe(2);

    const again = await request(app.getHttpServer())
      .post('/replenishments')
      .send({ commandId: 'cmd-cancel-recreate' })
      .expect(201);
    expect(again.body.qty).toBe(8);
  });

  it('refuses to cancel a posted movement and corrects it with a reverse movement', async () => {
    await seedBelowMinSuccess();
    const created = await request(app.getHttpServer())
      .post('/replenishments')
      .send({ commandId: 'cmd-reverse-create' })
      .expect(201);

    const confirmed = await request(app.getHttpServer())
      .post(`/replenishments/${created.body.taskId}/confirm`)
      .send({ commandId: 'cmd-reverse-confirm' })
      .expect(201);
    expect(confirmed.body.status).toBe('completed');
    expect(await qtyAt(SYNTHETIC.storageLocationId)).toBe(0);
    expect(await qtyAt(SYNTHETIC.pickLocationAId)).toBe(9);

    const cancel = await request(app.getHttpServer())
      .post(`/replenishments/${created.body.taskId}/cancel`)
      .send({ commandId: 'cmd-reverse-cancel' })
      .expect(409);
    expect(cancel.body.error).toBe('replenishment_historical_locked');
    expect(await movementCount()).toBe(1);

    const reversed = await request(app.getHttpServer())
      .post(`/replenishments/${created.body.taskId}/reverse`)
      .send({ commandId: 'cmd-reverse' })
      .expect(201);
    expect(reversed.body.type).toBe('replenish_reverse');
    expect(reversed.body.reversesOperationId).toBe(confirmed.body.operationId);
    expect(await qtyAt(SYNTHETIC.storageLocationId)).toBe(7);
    expect(await qtyAt(SYNTHETIC.pickLocationAId)).toBe(2);
    expect(await movementCount()).toBe(2);

    const journal = await request(app.getHttpServer()).get('/operations').expect(200);
    expect(journal.body.items.map((item: { type: string }) => item.type)).toEqual([
      'replenish',
      'replenish_reverse',
    ]);
  });

  it('rejects confirm when a legacy storage reservation would exceed remaining storage', async () => {
    await setRule('below_min');
    await setBalance(SYNTHETIC.pickLocationAId, 2);
    await setBalance(SYNTHETIC.storageLocationId, 10);
    await setLot(SYNTHETIC.storageLocationId, 'LOT-LEGACY', 10);
    await insertLegacyStockReservation(9, 'cmd-legacy-reserve');

    const created = await request(app.getHttpServer())
      .post('/replenishments')
      .send({ commandId: 'cmd-legacy-create' })
      .expect(201);
    expect(created.body.qty).toBe(8);
    expect(created.body.sourceLocationCode).toBe(SYNTHETIC.storageLocationCode);

    const before = await snapshotAccounting();
    expect(before.balances.find((row) => row.location_id === SYNTHETIC.storageLocationId)?.qty).toBe(10);
    expect(before.stockReservations).toEqual([
      expect.objectContaining({
        command_id: 'cmd-legacy-reserve',
        order_id: SYNTHETIC.secondOrderId,
        qty: 9,
        status: 'active',
      }),
    ]);
    expect(before.reservations).toEqual([]);
    expect(before.movements).toEqual([]);

    const confirmed = await request(app.getHttpServer())
      .post(`/replenishments/${created.body.taskId}/confirm`)
      .send({ commandId: 'cmd-legacy-confirm' })
      .expect(409);
    expect(confirmed.body.error).toBe('replenishment_confirm_legacy_reserved');

    const after = await snapshotAccounting();
    expect(after).toEqual(before);
    expect(await qtyAt(SYNTHETIC.storageLocationId)).toBe(10);
    expect(await qtyAt(SYNTHETIC.pickLocationAId)).toBe(2);
    expect(await movementCount()).toBe(0);

    const current = await request(app.getHttpServer()).get('/replenishments/current').expect(200);
    const task = current.body.tasks.find((item: { id: string }) => item.id === created.body.taskId);
    expect(task.status).toBe('open');
  });

  it('does not treat a new pick allocation as a legacy storage reservation on confirm', async () => {
    await setRule('below_min');
    await setBalance(SYNTHETIC.pickLocationAId, 2);
    await setBalance(SYNTHETIC.storageLocationId, 10);
    await setLot(SYNTHETIC.storageLocationId, 'LOT-NEW-RESERVE', 10);
    await reserveOrder(2, 'cmd-new-reserve-confirm');

    const created = await request(app.getHttpServer())
      .post('/replenishments')
      .send({ commandId: 'cmd-new-reserve-create' })
      .expect(201);
    expect(created.body.qty).toBe(10);

    const confirmed = await request(app.getHttpServer())
      .post(`/replenishments/${created.body.taskId}/confirm`)
      .send({ commandId: 'cmd-new-reserve-confirm-move' })
      .expect(201);
    expect(confirmed.body.status).toBe('completed');
    expect(confirmed.body.moved).toBe(true);
    expect(await qtyAt(SYNTHETIC.storageLocationId)).toBe(0);
    expect(await qtyAt(SYNTHETIC.pickLocationAId)).toBe(12);

    const snapshot = await snapshotAccounting();
    expect(snapshot.stockReservations).toEqual([
      expect.objectContaining({
        command_id: 'cmd-new-reserve-confirm',
        order_id: SYNTHETIC.fbsOrderId,
        qty: 2,
        status: 'active',
      }),
    ]);
    expect(snapshot.reservations).toEqual([
      expect.objectContaining({
        order_id: SYNTHETIC.fbsOrderId,
        location_id: SYNTHETIC.pickLocationAId,
        qty: 2,
        status: 'active',
      }),
    ]);
  });

  it('rejects a full reverse that would leave the pick cell below an active reservation', async () => {
    const posted = await seedPostedPickTen('cmd-reserve-guard');
    const reserved = await reserveOrder(9, 'cmd-reserve-guard-reserve');
    expect(reserved.body.allocations).toEqual([
      { locationCode: SYNTHETIC.pickLocationACode, qty: 9 },
    ]);
    const before = await snapshotAccounting();
    expect(before.balances.find((row) => row.location_id === SYNTHETIC.pickLocationAId)?.qty).toBe(10);
    expect(before.reservations).toEqual([
      expect.objectContaining({
        order_id: SYNTHETIC.fbsOrderId,
        location_id: SYNTHETIC.pickLocationAId,
        qty: 9,
        status: 'active',
      }),
    ]);
    expect(before.stockReservations).toEqual([
      expect.objectContaining({
        command_id: 'cmd-reserve-guard-reserve',
        order_id: SYNTHETIC.fbsOrderId,
        qty: 9,
        status: 'active',
      }),
    ]);
    expect(before.movements).toHaveLength(1);

    const reversed = await request(app.getHttpServer())
      .post(`/replenishments/${posted.taskId}/reverse`)
      .send({ commandId: 'cmd-reserve-guard-reverse' })
      .expect(409);
    expect(reversed.body.error).toBe('replenishment_reverse_reserved');
    expect(posted.reverseQty).toBe(8);

    const after = await snapshotAccounting();
    expect(after).toEqual(before);
    expect(await qtyAt(SYNTHETIC.pickLocationAId)).toBe(10);
    expect(await movementCount()).toBe(1);
  });

  it('allows a full reverse after the active reservation is released or moved', async () => {
    const released = await seedPostedPickTen('cmd-reserve-release');
    await reserveOrder(9, 'cmd-reserve-release-reserve');
    await request(app.getHttpServer())
      .post(`/replenishments/${released.taskId}/reverse`)
      .send({ commandId: 'cmd-reserve-release-blocked' })
      .expect(409);

    await db.query(`DELETE FROM pick_reservations WHERE order_id = $1 AND sku_id = $2`, [
      SYNTHETIC.fbsOrderId,
      SYNTHETIC.skuId,
    ]);

    const reversed = await request(app.getHttpServer())
      .post(`/replenishments/${released.taskId}/reverse`)
      .send({ commandId: 'cmd-reserve-release-ok' })
      .expect(201);
    expect(reversed.body.type).toBe('replenish_reverse');
    expect(reversed.body.qty).toBe(8);
    expect(await qtyAt(SYNTHETIC.pickLocationAId)).toBe(2);
    expect(await qtyAt(SYNTHETIC.storageLocationId)).toBe(8);
    expect(await movementCount()).toBe(2);

    await db.resetSyntheticState();
    const moved = await seedPostedPickTen('cmd-reserve-move');
    await reserveOrder(9, 'cmd-reserve-move-reserve');
    await request(app.getHttpServer())
      .post(`/replenishments/${moved.taskId}/reverse`)
      .send({ commandId: 'cmd-reserve-move-blocked' })
      .expect(409);

    await db.query(
      `UPDATE pick_reservations SET location_id = $2 WHERE order_id = $1 AND sku_id = $3`,
      [SYNTHETIC.fbsOrderId, SYNTHETIC.pickLocationBId, SYNTHETIC.skuId],
    );

    const movedReverse = await request(app.getHttpServer())
      .post(`/replenishments/${moved.taskId}/reverse`)
      .send({ commandId: 'cmd-reserve-move-ok' })
      .expect(201);
    expect(movedReverse.body.type).toBe('replenish_reverse');
    expect(await qtyAt(SYNTHETIC.pickLocationAId)).toBe(2);
    expect(await qtyAt(SYNTHETIC.storageLocationId)).toBe(8);
    const remaining = await db.query<{ location_id: string; qty: number; status: string }>(
      `SELECT location_id, qty, status FROM pick_reservations WHERE order_id = $1`,
      [SYNTHETIC.fbsOrderId],
    );
    expect(remaining.rows[0]).toEqual(
      expect.objectContaining({
        location_id: SYNTHETIC.pickLocationBId,
        qty: 9,
        status: 'active',
      }),
    );
  });

  it('serializes a concurrent production reserve with reverse using real locks', async () => {
    const posted = await seedPostedPickTen('cmd-reserve-race');
    await setRequestedQty(9);
    const before = await snapshotAccounting();
    const client = await db.getPool().connect();
    try {
      await client.query('BEGIN');
      await client.query(`SELECT id FROM skus WHERE id = $1 FOR UPDATE`, [SYNTHETIC.skuId]);
      await client.query(
        `SELECT b.location_id
         FROM stock_balances b
         JOIN locations l ON l.id = b.location_id
         WHERE b.sku_id = $1 AND l.kind = 'pick'
         ORDER BY b.location_id
         FOR UPDATE OF b`,
        [SYNTHETIC.skuId],
      );

      let reverseSettled = false;
      const reversePromise = request(app.getHttpServer())
        .post(`/replenishments/${posted.taskId}/reverse`)
        .send({ commandId: 'cmd-reserve-race-reverse' })
        .then((response) => {
          reverseSettled = true;
          return response;
        });

      await waitForBlockedLock();
      expect(reverseSettled).toBe(false);

      let reserveSettled = false;
      const reservePromise = request(app.getHttpServer())
        .post(`/fbs-orders/${SYNTHETIC.fbsOrderId}/reserve`)
        .send({ commandId: 'cmd-reserve-race-reserve', qty: 9 })
        .then((response) => {
          reserveSettled = true;
          return response;
        });

      await waitForBlockedLock(2);
      expect(reserveSettled).toBe(false);
      expect(reverseSettled).toBe(false);

      await client.query('COMMIT');
      const [reserved, reversed] = await Promise.all([reservePromise, reversePromise]);
      const pickQty = await qtyAt(SYNTHETIC.pickLocationAId);
      const reservedQty = (await snapshotAccounting()).reservations.reduce(
        (sum, row) => sum + row.qty,
        0,
      );
      expect(pickQty).toBeGreaterThanOrEqual(reservedQty);
      expect([reserved.status, reversed.status].sort()).not.toEqual([201, 201]);
      if (reserved.status === 201) {
        expect(reserved.body.allocations).toEqual([
          { locationCode: SYNTHETIC.pickLocationACode, qty: 9 },
        ]);
        expect(reversed.status).toBe(409);
        expect(reversed.body.error).toBe('replenishment_reverse_reserved');
      } else {
        expect(reversed.status).toBe(201);
        expect(reserved.status).toBe(409);
      }
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }

    const after = await snapshotAccounting();
    const pickQty = await qtyAt(SYNTHETIC.pickLocationAId);
    const reservedQty = after.reservations.reduce((sum, row) => sum + row.qty, 0);
    expect(pickQty).toBeGreaterThanOrEqual(reservedQty);
    expect(after.lots.length).toBeGreaterThan(0);
    if (reservedQty === 9) {
      expect(pickQty).toBe(10);
      expect(after.balances).toEqual(before.balances);
      expect(after.movements).toEqual(before.movements);
      expect(after.stockReservations).toHaveLength(1);
      expect(await movementCount()).toBe(1);
    } else {
      expect(pickQty).toBe(2);
      expect(reservedQty).toBe(0);
      expect(after.stockReservations).toHaveLength(0);
      expect(await movementCount()).toBe(2);
    }
  });

  it('keeps pick stock and allocations consistent when reserve and reverse race', async () => {
    const posted = await seedPostedPickTen('cmd-reserve-http-race');
    await setRequestedQty(9);

    const [reserved, reversed] = await Promise.all([
      request(app.getHttpServer())
        .post(`/fbs-orders/${SYNTHETIC.fbsOrderId}/reserve`)
        .send({ commandId: 'cmd-reserve-http-race-reserve', qty: 9 }),
      request(app.getHttpServer())
        .post(`/replenishments/${posted.taskId}/reverse`)
        .send({ commandId: 'cmd-reserve-http-race-reverse' }),
    ]);

    const pickQty = await qtyAt(SYNTHETIC.pickLocationAId);
    const reservedQty = (await snapshotAccounting()).reservations.reduce(
      (sum, row) => sum + row.qty,
      0,
    );
    expect(pickQty).toBeGreaterThanOrEqual(reservedQty);
    expect([reserved.status, reversed.status].sort()).not.toEqual([201, 201]);

    if (reserved.status === 201) {
      expect(reversed.status).toBe(409);
      expect(reversed.body.error).toBe('replenishment_reverse_reserved');
      expect(pickQty).toBe(10);
      expect(reservedQty).toBe(9);
      expect(await movementCount()).toBe(1);
    } else {
      expect(reversed.status).toBe(201);
      expect(reserved.status).toBe(409);
      expect(pickQty).toBe(2);
      expect(reservedQty).toBe(0);
      expect(await movementCount()).toBe(2);
    }
  });

  it('returns the original confirm result after a lost response and does not move stock twice', async () => {
    await seedBelowMinSuccess();
    const created = await request(app.getHttpServer())
      .post('/replenishments')
      .send({ commandId: 'cmd-lost-create' })
      .expect(201);

    const payload = { commandId: 'cmd-lost-confirm' };
    const first = await request(app.getHttpServer())
      .post(`/replenishments/${created.body.taskId}/confirm`)
      .send(payload)
      .expect(201);
    const replay = await request(app.getHttpServer())
      .post(`/replenishments/${created.body.taskId}/confirm`)
      .send(payload)
      .expect(201);

    expect(first.body.replayed).toBe(false);
    expect(replay.body.replayed).toBe(true);
    expect(replay.body.operationId).toBe(first.body.operationId);
    expect(await movementCount()).toBe(1);
    expect(await qtyAt(SYNTHETIC.storageLocationId)).toBe(0);
    expect(await qtyAt(SYNTHETIC.pickLocationAId)).toBe(9);
  });
});
