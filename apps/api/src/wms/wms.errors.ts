import { HttpException, HttpStatus } from '@nestjs/common';

export class WmsError extends HttpException {
  constructor(
    status: HttpStatus,
    readonly errorCode: string,
    message: string,
  ) {
    super({ statusCode: status, error: errorCode, message }, status);
  }
}

export function invalidQuantity(message = 'Количество должно быть целым числом больше нуля'): WmsError {
  return new WmsError(HttpStatus.BAD_REQUEST, 'invalid_quantity', message);
}

export function invalidCommand(message = 'Нужен непустой commandId'): WmsError {
  return new WmsError(HttpStatus.BAD_REQUEST, 'invalid_command', message);
}

export function quantityMismatch(): WmsError {
  return new WmsError(
    HttpStatus.CONFLICT,
    'quantity_mismatch',
    'Фактическое количество не совпадает с ожидаемым. Подтверждение отклонено.',
  );
}

export function commandConflict(): WmsError {
  return new WmsError(
    HttpStatus.CONFLICT,
    'command_conflict',
    'commandId уже использован с другими параметрами. Повтор отклонён.',
  );
}

export function insufficientAvailable(): WmsError {
  return new WmsError(
    HttpStatus.CONFLICT,
    'insufficient_available',
    'Недостаточно доступного остатка для резерва. Учёт не изменён.',
  );
}

export function stockNotReservable(): WmsError {
  return new WmsError(
    HttpStatus.CONFLICT,
    'stock_not_reservable',
    'Резервировать можно только свободный остаток ячеек отбора. Товар на приёмке, хранении или в HOLD недоступен для резерва.',
  );
}

export function reserveQtyMismatch(): WmsError {
  return new WmsError(
    HttpStatus.CONFLICT,
    'reserve_qty_mismatch',
    'Количество резерва должно совпадать с запрошенным количеством строки заказа.',
  );
}

export function orderAlreadyReserved(): WmsError {
  return new WmsError(
    HttpStatus.CONFLICT,
    'order_already_reserved',
    'Заказ уже зарезервирован. Повтор новой командой отклонён.',
  );
}

export function replenishmentNotNeeded(message: string): WmsError {
  return new WmsError(HttpStatus.CONFLICT, 'replenishment_not_needed', message);
}

export function replenishmentRuleInvalid(message: string): WmsError {
  return new WmsError(HttpStatus.CONFLICT, 'replenishment_rule_invalid', message);
}

export function replenishmentTaskConflict(message: string): WmsError {
  return new WmsError(HttpStatus.CONFLICT, 'replenishment_task_conflict', message);
}

export function replenishmentHistoricalLocked(): WmsError {
  return new WmsError(
    HttpStatus.CONFLICT,
    'replenishment_historical_locked',
    'Проведённое движение нельзя удалить или отменить. Исправление выполняется отдельным обратным движением.',
  );
}

export function replenishmentReverseBlockedByReservation(): WmsError {
  return new WmsError(
    HttpStatus.CONFLICT,
    'replenishment_reverse_reserved',
    'Обратное движение отклонено: активный резерв целевой ячейки превысил бы остаток. Снимите или переместите резерв. Учёт не изменён.',
  );
}

export function replenishmentConfirmBlockedByLegacyReservation(): WmsError {
  return new WmsError(
    HttpStatus.CONFLICT,
    'replenishment_confirm_legacy_reserved',
    'Проведение пополнения отклонено: остаток хранения стал бы меньше активного legacy-резерва. Учёт не изменён.',
  );
}

export function pickSkuMismatch(): WmsError {
  return new WmsError(
    HttpStatus.CONFLICT,
    'pick_sku_mismatch',
    'SKU не совпадает с активной allocation заказа. Отбор отклонён, учёт не изменён.',
  );
}

export function pickCellMismatch(): WmsError {
  return new WmsError(
    HttpStatus.CONFLICT,
    'pick_cell_mismatch',
    'Ячейка не назначена активной allocation этого заказа. Отбор отклонён, учёт не изменён.',
  );
}

export function pickOverQty(): WmsError {
  return new WmsError(
    HttpStatus.CONFLICT,
    'pick_over_qty',
    'Количество превышает allocation ячейки. Over-pick отклонён, учёт не изменён.',
  );
}

export function pickNotReady(message: string): WmsError {
  return new WmsError(HttpStatus.CONFLICT, 'pick_not_ready', message);
}

export function pickTaskConflict(message: string): WmsError {
  return new WmsError(HttpStatus.CONFLICT, 'pick_task_conflict', message);
}

export function pickLotCoverageMismatch(): WmsError {
  return new WmsError(
    HttpStatus.CONFLICT,
    'insufficient_lot_qty',
    'Количество партий не покрывает перемещаемый остаток. Учёт не изменён.',
  );
}
