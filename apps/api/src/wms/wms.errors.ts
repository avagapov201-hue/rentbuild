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
