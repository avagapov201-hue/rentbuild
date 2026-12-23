import { Body, Controller, Get, Param, Post } from '@nestjs/common';
import { PickingService } from './picking.service';
import { ReplenishmentService } from './replenishment.service';
import { WmsService } from './wms.service';

@Controller()
export class WmsController {
  constructor(
    private readonly wms: WmsService,
    private readonly replenishment: ReplenishmentService,
    private readonly picking: PickingService,
  ) {}

  @Get('inbound-shipments/current')
  getCurrentShipment() {
    return this.wms.getCurrentShipment();
  }

  @Post('inbound-shipments/:id/receive')
  receive(
    @Param('id') id: string,
    @Body() body: { commandId?: unknown; actualQty?: unknown },
  ) {
    return this.wms.receive(id, body ?? {});
  }

  @Post('inbound-shipments/:id/putaway')
  putaway(
    @Param('id') id: string,
    @Body() body: { commandId?: unknown; qty?: unknown },
  ) {
    return this.wms.putaway(id, body ?? {});
  }

  @Get('stock')
  getStock() {
    return this.wms.getStock();
  }

  @Get('operations')
  getOperations() {
    return this.wms.getOperations();
  }

  @Get('fbs-orders/current')
  getCurrentOrder() {
    return this.wms.getCurrentOrder();
  }

  @Post('fbs-orders/:id/reserve')
  reserve(
    @Param('id') id: string,
    @Body() body: { commandId?: unknown; qty?: unknown },
  ) {
    return this.wms.reserve(id, body ?? {});
  }

  @Get('replenishments/current')
  getCurrentReplenishment() {
    return this.replenishment.getCurrent();
  }

  @Post('replenishments')
  createReplenishment(
    @Body() body: { commandId?: unknown; skuId?: unknown; orderId?: unknown },
  ) {
    return this.replenishment.create(body ?? {});
  }

  @Post('replenishments/:id/confirm')
  confirmReplenishment(
    @Param('id') id: string,
    @Body() body: { commandId?: unknown },
  ) {
    return this.replenishment.confirm(id, body ?? {});
  }

  @Post('replenishments/:id/cancel')
  cancelReplenishment(
    @Param('id') id: string,
    @Body() body: { commandId?: unknown },
  ) {
    return this.replenishment.cancel(id, body ?? {});
  }

  @Post('replenishments/:id/reverse')
  reverseReplenishment(
    @Param('id') id: string,
    @Body() body: { commandId?: unknown },
  ) {
    return this.replenishment.reverse(id, body ?? {});
  }

  @Get('picks/current')
  getCurrentPick() {
    return this.picking.getCurrent();
  }

  @Post('picks')
  createPick(@Body() body: { commandId?: unknown }) {
    return this.picking.create(body ?? {});
  }

  @Post('picks/:id/confirm')
  confirmPick(
    @Param('id') id: string,
    @Body() body: { commandId?: unknown; picks?: unknown },
  ) {
    return this.picking.confirm(id, body ?? {});
  }
}
