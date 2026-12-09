import { MiddlewareConsumer, Module } from '@nestjs/common';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { HttpModule } from '@nestjs/axios';
import { DatabaseModule } from './common/database.module';
import { ConfigModule } from '@nestjs/config';
import { MiddlewareServices } from './common/middleware/middleware.service';
import { JwtModule } from '@nestjs/jwt';
import { JwtStrategy } from './common/guards/jwt.strategy';
import { TypeOrmModule } from '@nestjs/typeorm';
import { UserRolesMapping } from './common/entities/UserRoleMapping.entity';
import { UserTenantMapping } from './common/entities/UserTenantMapping.entity';
import { PermissionsService } from './common/service/permissions.service';
import { SupportSessionService } from './common/service/support-session.service';
import { GatewayService } from './middleware/gateway.service';
import { MiddlewareLoggerModule } from './common/loggers/logger.module';
import { DataValidationService } from './common/service/dataValidation.service';
import { CohortMembers } from './common/entities/CohortMembers.entity';
import { Cohort } from './common/entities/Cohort.entity';
import { LoggingMiddleware } from './common/loggers/logging.middleware';
import { MetricsModule } from './common/metrics/metrics.module';
import { MetricsMiddleware } from './common/metrics/metrics.middleware';
import { TerminusModule } from '@nestjs/terminus';
import { HealthController } from './health/health.controller';
import { HealthService } from './health/health.service';
import { AppCacheModule } from './common/cache/cache.module';
import { RbacCacheController } from './common/rbac/rbac-cache.controller';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    AppCacheModule,
    TypeOrmModule.forFeature([
      UserRolesMapping,
      UserTenantMapping,
      CohortMembers,
      Cohort,
    ]),
    HttpModule,
    DatabaseModule,
    JwtModule,
    MiddlewareLoggerModule,
    MetricsModule,
    TerminusModule,
  ],
  controllers: [AppController, HealthController, RbacCacheController],
  providers: [
    AppService,
    MiddlewareServices,
    JwtStrategy,
    PermissionsService,
    SupportSessionService,
    GatewayService,
    DataValidationService,
    HealthService,
  ],
})
export class AppModule {
  configure(consumer: MiddlewareConsumer) {
    // Apply LoggingMiddleware globally
    consumer.apply(LoggingMiddleware).forRoutes('*');
    
    // Apply MetricsMiddleware globally for Prometheus metrics
    consumer.apply(MetricsMiddleware).forRoutes('*');
    
    // Apply MiddlewareServices globally
    consumer.apply(MiddlewareServices).forRoutes('*');
  }
}
