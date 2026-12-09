import { HttpException, HttpStatus, Inject, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { ConfigService } from '@nestjs/config';
import { Cache } from 'cache-manager';
import { Repository } from 'typeorm';
import { UserRolesMapping } from '../entities/UserRoleMapping.entity';
import { MiddlewareLogger } from '../loggers/logger.service';

/** Message codes the learner app turns into text (the user service uses the same family of codes) */
export const SUPPORT_SESSION_ENDED = 'SUPPORT_SESSION_ENDED';
export const SUPPORT_SESSION_READ_ONLY = 'SUPPORT_SESSION_READ_ONLY';

/**
 * Methods that never change data. Everything else is refused in a support session unless the route is a
 * known read that the learner app sends as POST (below, plus SUPPORT_READ_POST_PATHS from the environment).
 */
const SAFE_METHODS = ['get', 'head', 'options'];

/** Route patterns (as apiConfig names them) of POST requests that only read, or that end the session itself */
export const SUPPORT_READ_POSTS = [
  '/user/v1/list',
  '/user/v1/cohortmember/list',
  '/user/v1/country/list',
  '/user/v1/forms/submissions/search',
  '/user/v1/elasticsearch/users/search',
  '/user/v1/masters/role/list',
  '/lms-service/v1/courses/search',
  '/v1/tracking/content/search',
  '/v1/tracking/content/list',
  '/v1/tracking/content/search/status',
  '/v1/tracking/content/course/status',
  '/v1/tracking/content/unit/status',
  '/v1/tracking/content/course/inprogress',
  '/v1/tracking/assessment/search',
  '/v1/tracking/assessment/search/status',
  '/v1/tracking/assessment/list',
  '/user/v1/support/sessions/end-current',
];

interface SessionInfo {
  /** false when the token belongs to no support session (every ordinary sign-in) */
  support: boolean;
  sessionId?: string;
  status?: string;
  expiresAt?: number;
}

/** A positive answer is kept briefly so End session takes effect within seconds; a negative one longer. */
const CACHE_MS_SUPPORT = 5_000;
const CACHE_MS_NONE = 60_000;

/**
 * Support sign-in (user service src/support, sql/032). A token that belongs to a support session is recognised by its
 * Keycloak session id. In such a session writes are refused, an ended or expired session is refused, and every request
 * is logged (route pattern and method only: no ids, query values, bodies or tokens).
 */
@Injectable()
export class SupportSessionService {
  constructor(
    @InjectRepository(UserRolesMapping) private readonly repository: Repository<UserRolesMapping>,
    @Inject(CACHE_MANAGER) private readonly cache: Cache,
    private readonly configService: ConfigService,
    private readonly logger: MiddlewareLogger,
  ) {}

  private extraReadPosts(): string[] {
    return String(this.configService.get('SUPPORT_READ_POST_PATHS') || '')
      .split(',')
      .map((p) => p.trim())
      .filter(Boolean);
  }

  async lookup(sid: string): Promise<SessionInfo> {
    const key = `support:sid:${sid}`;
    try {
      const cached = await this.cache.get<SessionInfo>(key);
      if (cached) return cached;
    } catch {
      /* a cache failure falls through to the database */
    }
    const rows = await this.repository.query(
      `SELECT "sessionId", "status", "expiresAt" FROM "SupportSessions" WHERE "keycloakSid" = $1 LIMIT 1`,
      [sid],
    );
    const info: SessionInfo = rows.length
      ? { support: true, sessionId: rows[0].sessionId, status: rows[0].status, expiresAt: new Date(rows[0].expiresAt).getTime() }
      : { support: false };
    try {
      await this.cache.set(key, info, info.support ? CACHE_MS_SUPPORT : CACHE_MS_NONE);
    } catch {
      /* not cached: the next request asks again */
    }
    return info;
  }

  /**
   * Called for every authenticated request. Throws (403 or 401) to stop it; returns for ordinary tokens.
   * `routePattern` is the route as apiConfig names it, so ids never reach the log.
   */
  async enforce(sid: string | undefined, method: string, routePattern: string): Promise<void> {
    if (!sid) return;
    let info: SessionInfo;
    try {
      info = await this.lookup(sid);
    } catch (error) {
      // The user's own sign-in must not break because the session table can't be read (e.g. SQL 032 not run yet)
      this.logger.warn(`support session lookup failed: ${(error as Error).message}`);
      return;
    }
    if (!info.support) return;

    if (info.status !== 'open' || !info.expiresAt || info.expiresAt <= Date.now()) {
      throw new HttpException(SUPPORT_SESSION_ENDED, HttpStatus.UNAUTHORIZED);
    }

    const m = method.toLowerCase();
    const allowed =
      SAFE_METHODS.includes(m) ||
      (m === 'post' && (SUPPORT_READ_POSTS.includes(routePattern) || this.extraReadPosts().includes(routePattern)));
    this.record(info.sessionId as string, method, routePattern, !allowed);
    if (!allowed) throw new HttpException(SUPPORT_SESSION_READ_ONLY, HttpStatus.FORBIDDEN);
  }

  /** Fire and forget: a logging failure never changes the answer to the user */
  private record(sessionId: string, method: string, path: string, blocked: boolean) {
    const writes = [
      this.repository.query(
        `INSERT INTO "SupportSessionActions" ("sessionId", "method", "path", "blocked") VALUES ($1, $2, $3, $4)`,
        [sessionId, method.toUpperCase().slice(0, 8), path.slice(0, 300), blocked],
      ),
    ];
    if (blocked) {
      writes.push(
        this.repository.query(`UPDATE "SupportSessions" SET "writesBlocked" = "writesBlocked" + 1 WHERE "sessionId" = $1`, [sessionId]),
      );
    }
    Promise.all(writes).catch((error) => this.logger.warn(`support session log failed: ${error.message}`));
  }
}
