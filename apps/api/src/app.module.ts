import { Module } from '@nestjs/common';
import { AppController } from './app.controller';
import { DatabaseService } from './db/database.service';
import { WmsController } from './wms/wms.controller';
import { WmsService } from './wms/wms.service';

@Module({
  controllers: [AppController, WmsController],
  providers: [DatabaseService, WmsService],
})
export class AppModule {}
