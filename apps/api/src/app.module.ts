import { Module } from '@nestjs/common';
import { AppController } from './app.controller';
import { DatabaseService } from './db/database.service';
import { PickingService } from './wms/picking.service';
import { ReplenishmentService } from './wms/replenishment.service';
import { WmsController } from './wms/wms.controller';
import { WmsService } from './wms/wms.service';

@Module({
  controllers: [AppController, WmsController],
  providers: [DatabaseService, WmsService, ReplenishmentService, PickingService],
})
export class AppModule {}
