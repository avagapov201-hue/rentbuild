import { Body, Controller, Get, Param, Post } from '@nestjs/common';
import { WmsService } from './wms.service';

@Controller()
export class WmsController {
  constructor(private readonly wms: WmsService) {}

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
}
