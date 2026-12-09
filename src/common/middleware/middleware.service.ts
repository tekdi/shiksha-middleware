import { Request, Response, NextFunction } from 'express';
import * as https from 'node:https';
import * as http from 'node:http';
import {
  Injectable,
  HttpException,
  HttpStatus,
  BadRequestException,
} from '@nestjs/common';
import {
  apiList,
  regexPatterns,
  urlPatterns,
  publicAPI,
  apiListForAcademicYear,
  webhookEndpoints,
  RBAC_TOKEN_PATH,
} from './apiConfig';
import { ExecutionContextHost } from '@nestjs/core/helpers/execution-context-host';
import { JwtAuthGuard } from '../guards/jwt-auth.guard';
import { Reflector } from '@nestjs/core';
import { GatewayService } from 'src/middleware/gateway.service';
import { MiddlewareLogger } from '../loggers/logger.service';
import { PermissionsService } from '../service/permissions.service';
import { SupportSessionService } from '../service/support-session.service';
import APIResponse from 'src/common/response/response';
import { ConfigService } from '@nestjs/config';
import { DataValidationService } from '../service/dataValidation.service';
import { RBAC_CACHE_INVALIDATE_PATH } from '../rbac/rbac-cache.controller';
import {
  appendRoleFlags,
  isReservedFlagKey,
  stripClientRoleFlags,
  setQueryParam,
} from './role-flags';
import * as multer from 'multer';
import * as FormData from 'form-data';
const upload = multer({
  limits: {
    fileSize: 200 * 1024 * 1024, // 200 MB for general multipart
  },
});

// Endpoints where the middleware pipes raw bytes directly to the service.
// The service owns parsing, disk storage, and size validation — no buffering here.
const RAW_PIPE_ENDPOINTS = new Set([
  '/assessment/v1/file/upload',
  // Video lesson files (up to 500MB) — LMS validates type and size itself
  '/lms-service/v1/media/upload-video',
  // Image block files (up to 10MB) — LMS validates type and size and returns its own 400s
  '/lms-service/v1/media/upload-image',
]);

// Files the LMS stores on local disk and serves statically. Opened from <img>, <iframe>
// and links, which cannot send Authorization/tenantid, so these skip auth and the
// whitelist: read-only, streamed with the LMS's own Content-Type.
const LMS_UPLOADS_PREFIX = '/lms-service/uploads/';

/** Paths that return binary (arraybuffer + res.end in gateway, not res.json). */
const ENDPOINT_FILE_TYPE_DEFAULTS: Record<string, string> = {
  '/aspirespecific/certificate/render-PDF': 'pdf',
  '/lms-service/v1/certificate/render-PDF': 'pdf',
};

@Injectable()
export class MiddlewareServices {
  constructor(
    private readonly reflector: Reflector,
    private gatewayService: GatewayService,
    private readonly middlewareLogger: MiddlewareLogger,
    private permissionService: PermissionsService,
    private configService: ConfigService,
    private dataValidationService: DataValidationService,
    private supportSessions: SupportSessionService,
  ) { }

  async use(req: Request, res: Response, next: NextFunction) {
    try {
      // First thing on every request, before any routing or authorization
      // decision: remove anything the client sent under a reserved role-flag
      // parameter. Only `forwardRequest` may set those, and only for the roles
      // actually resolved for this user.
      stripClientRoleFlags(req);

      const originalUrl = req.originalUrl;
      if (originalUrl.split('?')[0].startsWith(LMS_UPLOADS_PREFIX)) {
        return await this.streamLmsUpload(req, res);
      }

      let reqUrl = originalUrl.split('?')[0];
      const withPattern = this.matchUrl(reqUrl);
      reqUrl = withPattern || reqUrl;
      //check for public api
      if (!publicAPI.includes(reqUrl)) {
        //check for tenantId
        const tenantId: any = req.headers['tenantid'];
        if (!tenantId?.trim()) {
          throw new BadRequestException('Tenant id not found');
        }
        // Basic check if user is a valid keyCloack user, if tenant ID present in the request
        const context = new ExecutionContextHost([req, res, next]);
        // Create an instance of the JwtAuthGuard
        // (AuthGuard('jwt') takes no constructor args — the Reflector previously
        // passed here was silently discarded.)
        const guard = new JwtAuthGuard();
        // custom jwt.strategy will get executed
        await guard.canActivate(context);

        // The frontend refetches its RBAC token after login and on tenant switch,
        // and drives menu visibility from that response. Rewarming the privilege
        // cache from the database on this same request keeps the middleware's view
        // of a user's privileges in step with the frontend's — without it, a
        // privilege change appears in the menu while APIs keep rejecting from a
        // stale cache entry until the TTL expires.
        if (reqUrl === RBAC_TOKEN_PATH) {
          await this.permissionService.refreshPrivilegesAndRoles(
            (req as any).userId,
            tenantId,
          );
        }
          // A token of a support session (login as user) is read only, time limited and logged
        await this.supportSessions.enforce((req as any).tokenSid, req.method, reqUrl);
      }
      //check for academic year
      if (apiListForAcademicYear.includes(reqUrl)) {
        if (!req.headers['academicyearid']) {
          throw new BadRequestException('Academic year id not found');
        }
      }
      // Skip whitelist check for local endpoints like /metrics
      const localEndpoints = ['/metrics', '/api/swagger-docs', '/health', '/health/live', '/health/ready', RBAC_CACHE_INVALIDATE_PATH];
      if (localEndpoints.includes(reqUrl)) {
        // Allow local endpoints to proceed without forwarding
        return next();
      }

      if (apiList[reqUrl]) {
        // check API is whitelisted
        if (!apiList[reqUrl][req.method.toLowerCase()]) {
          throw new HttpException(
            'SHIKSHA_API_WHITELIST: URL not whitelisted',
            HttpStatus.FORBIDDEN,
          );
        }
        this.middlewareLogger.log(
          reqUrl + ': ' + apiList[reqUrl][req.method.toLowerCase()],
        );
        let checksToExecute = [];
        const methodConfig = apiList[reqUrl][req.method.toLowerCase()];
        const hasRoleCheck = !!methodConfig.ROLE_CHECK;
        const hasPrivilegeCheck = !!methodConfig.PRIVILEGE_CHECK;

        // Where a route declares BOTH checks, either one matching is enough -
        // a user with the right role but no matching privilege still gets in,
        // and a user with the right privilege but an unmapped/legacy role
        // (e.g. a role never added to a rolesGroup) also gets in. Only reject
        // when BOTH checks reject. Routes with just one check are unaffected.
        if (hasRoleCheck && hasPrivilegeCheck) {
          checksToExecute.push(
            new Promise((resolve, reject) => {
              const roleResult = new Promise((res, rej) =>
                this.urlChecks.ROLE_CHECK(
                  res,
                  rej,
                  req,
                  methodConfig.ROLE_CHECK,
                  reqUrl,
                ),
              );
              const privilegeResult = new Promise((res, rej) =>
                this.urlChecks.PRIVILEGE_CHECK(
                  res,
                  rej,
                  req,
                  methodConfig.PRIVILEGE_CHECK,
                  reqUrl,
                ),
              );
              Promise.allSettled([roleResult, privilegeResult]).then(
                ([roleOutcome, privilegeOutcome]: any) => {
                  if (
                    roleOutcome.status === 'fulfilled' ||
                    privilegeOutcome.status === 'fulfilled'
                  ) {
                    return resolve(true);
                  }
                  return reject(
                    privilegeOutcome.reason ?? roleOutcome.reason,
                  );
                },
              );
            }),
          );
        }

        // Iterate for remaining checks defined for API and push to array.
        // ROLE_CHECK/PRIVILEGE_CHECK are skipped here when both are present -
        // they were already combined into the single OR-check above.
        methodConfig.checksNeeded?.forEach((CHECK) => {
          if (
            (CHECK === 'ROLE_CHECK' || CHECK === 'PRIVILEGE_CHECK') &&
            hasRoleCheck &&
            hasPrivilegeCheck
          ) {
            return;
          }
          checksToExecute.push(
            new Promise((res, rej) => {
              if (
                methodConfig[CHECK] &&
                typeof this.urlChecks[CHECK] === 'function'
              ) {
                this.urlChecks[CHECK](res, rej, req, methodConfig[CHECK], reqUrl);
              }
            }),
          );
        });

        // Awaited so a downstream failure surfaces in this try/catch rather than
        // escaping as an unhandled rejection with no response sent.
        await this.executeChecks(req, res, next, checksToExecute);
      } else {
        //If API is not whitelisted
        this.middlewareLogger.log(
          `msg: 'SHIKSHA_API_WHITELIST: URL not whitelisted',
          reqPath: ${req.path},
          reqOriginalUrl: ${req.originalUrl},
          method: ${req.method}`,
        );
        throw new HttpException(
          'SHIKSHA_API_WHITELIST: URL not whitelisted',
          HttpStatus.FORBIDDEN,
        );
      }
    } catch (error) {
      this.middlewareLogger.error(
        `Error in middleware: ${error.message}`,
        error,
      );
      return APIResponse.error(
        res,
        'api.middleware',
        null,
        error.message,
        error.response?.status || error.status || 500,
      );
    }
  }

  async forwardRequest(req: Request, res: Response) {
    const microserviceUrl = this.getMicroserviceUrl(req.originalUrl);
    const originalUrl = req.originalUrl.split('?');
    const reqUrl = this.matchUrl(originalUrl[0]) || originalUrl[0];
    let forwardUrl = this.constructForwardUrl(reqUrl, originalUrl, apiList);

    let fullUrl = `${microserviceUrl}${forwardUrl}`;
    const token = req.headers['authorization']
      ? req.headers['authorization'].replace('Bearer ', '').trim()
      : '';
    //get userId
    if (req.method.toLowerCase() != 'get' && req?.headers['authorization']) {
      // Trust only the `sub` that JwtStrategy set after verifying the signature.
      // Public routes skip the guard entirely, so this is correctly undefined
      // there and nothing is injected.
      const userId: string | undefined = (req as any).userId;
      if (userId) {
        // Replace, not append: a client-sent userId must neither survive nor be
        // duplicated (a repeated param reaches the service as an array).
        fullUrl = setQueryParam(fullUrl, 'userId', userId);
      }
    }
    // Tell the service which validations to relax for this caller — observer
    // today, whatever `ROLE_FLAGS` lists tomorrow. Derived from the roles
    // JwtStrategy resolved from the database for this tenant; client copies of
    // these parameters were already dropped on the way in. A no-op for a caller
    // holding no flagged role, and on public routes where the guard never ran.
    fullUrl = appendRoleFlags(fullUrl, (req as any).userRoles);

    this.middlewareLogger.debug(`forwarding to: ${fullUrl}`);

    // Check if this is a file request
    const fileType = this.detectFileType(reqUrl);

    // Log file request detection for debugging
    if (fileType) {
      this.middlewareLogger.log(
        `File request detected: ${fileType} for endpoint: ${reqUrl}`,
      );
    }

    // For endpoints in RAW_PIPE_ENDPOINTS: pipe raw bytes directly to the service.
    // No multer parsing in middleware — zero memory buffering, service owns everything.
    if (req.is('multipart/form-data') && RAW_PIPE_ENDPOINTS.has(reqUrl)) {
      return await this.streamRawToService(req, fullUrl, res);
    }

    // Handle multipart/form-data first (file uploads)
    if (req.is('multipart/form-data')) {
      this.middlewareLogger.log(
        `Multipart request detected for endpoint: ${reqUrl}`,
      );
      const reqObject = await this.processMultipartForm(req, res);
      if (reqObject) {
        const formData = this.prepareFormData(reqObject);

        // If this endpoint also returns a file, use file handler
        if (fileType) {
          this.middlewareLogger.log(
            `Multipart + File response detected: ${fileType} for endpoint: ${reqUrl}`,
          );
          return await this.gatewayService.handleFileRequestWithMultipart(
            req.method,
            fullUrl,
            formData,
            req.headers,
            res,
            fileType,
          );
        }

        // Otherwise use regular multipart handler
        return await this.gatewayService.handleRequestForMultipartData(
          res,
          fullUrl,
          req.method,
          formData,
          req.headers,
          token,
        );
      }
    }

    // Handle file requests (non-multipart)
    if (fileType) {
      return await this.gatewayService.handleFileRequest(
        req.method,
        fullUrl,
        req.body,
        req.headers,
        res,
        fileType,
      );
    }

    // Check if this is a webhook endpoint that needs raw body preservation
    const isWebhookEndpoint = webhookEndpoints.includes(reqUrl);

    // For webhook endpoints, use raw body if available to preserve exact formatting
    const bodyToForward = isWebhookEndpoint && (req as any).rawBody
      ? (req as any).rawBody
      : req.body;

    // Handle regular JSON requests
    return await this.gatewayService.handleRequest(
      req.method,
      fullUrl,
      bodyToForward,
      req.headers,
      apiList[reqUrl].changeResponse,
      res,
    );
  }

  // Construct forward URL based on redirect or original URL
  constructForwardUrl(
    reqUrl: string,
    originalUrlParts: string[],
    apiList: any,
  ): string {
    const queryString = originalUrlParts[1] ? `?${originalUrlParts[1]}` : '';
    const redirectUrl = apiList[reqUrl]?.redirectUrl;

    if (redirectUrl) {
      return (
        this.getDynamicRedirectUrl(originalUrlParts[0], reqUrl, redirectUrl) +
        queryString
      );
    }

    return originalUrlParts[0] + queryString;
  }

  // Handle dynamic URLs with placeholders
  getDynamicRedirectUrl(
    originalUrlBase,
    reqUrl: string,
    redirectUrl: string,
  ): string {
    if (reqUrl.includes(':')) {
      const reqUrlParts = originalUrlBase.split('/');
      const dynamicId = reqUrlParts[reqUrlParts.length - 1];
      const redirectUrlParts = redirectUrl.split('/');
      redirectUrlParts[redirectUrlParts.length - 1] = dynamicId;
      return redirectUrlParts.join('/');
    }
    return redirectUrl;
  }

  // Pipe raw multipart bytes directly to the target service using Node's built-in http/https.
  // req is a Readable stream — bytes flow client → middleware → service with zero RAM buffering.
  streamRawToService(req: Request, fullUrl: string, res?: Response): Promise<any> {
    return new Promise((resolve, reject) => {
      const targetUrl = new URL(fullUrl);
      const isHttps = targetUrl.protocol === 'https:';
      const transport = isHttps ? https : http;

      const headers = { ...req.headers };
      headers['host'] = targetUrl.host;
      delete headers['connection'];

      const proxyReq = transport.request(
        {
          hostname: targetUrl.hostname,
          port: targetUrl.port || (isHttps ? 443 : 80),
          path: targetUrl.pathname + targetUrl.search,
          method: req.method,
          headers,
        },
        (proxyRes: any) => {
          if (res && proxyRes.statusCode >= 400) {
            res.status(proxyRes.statusCode);
          }
          const chunks: Uint8Array[] = [];
          proxyRes.on('data', (chunk: Uint8Array) => chunks.push(chunk));
          proxyRes.on('end', () => {
            const body = Buffer.concat(chunks).toString('utf8');
            try {
              resolve(JSON.parse(body));
            } catch {
              resolve(body);
            }
          });
          proxyRes.on('error', reject);
        },
      );

      proxyReq.on('error', reject);
      req.on('aborted', () => proxyReq.destroy());
      req.pipe(proxyReq);
    });
  }

  // Stream an uploaded file from the LMS to the client without buffering it.
  streamLmsUpload(req: Request, res: Response): Promise<void> {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      throw new HttpException(
        'SHIKSHA_API_WHITELIST: URL not whitelisted',
        HttpStatus.FORBIDDEN,
      );
    }
    // req.path is relative to the middleware mount point, so use originalUrl
    const filePath = req.originalUrl.split('?')[0];
    // express.static on the LMS also rejects traversal; refuse it here too
    if (decodeURIComponent(filePath).split('/').includes('..')) {
      throw new BadRequestException('Invalid file path');
    }
    const target = new URL(filePath, this.configService.get('LMS_SERVICE'));
    const transport = target.protocol === 'https:' ? https : http;

    return new Promise((resolve, reject) => {
      const headers: Record<string, string> = {};
      // Range lets browsers seek in videos and page through large PDFs
      for (const h of ['range', 'if-none-match', 'if-modified-since']) {
        if (req.headers[h]) headers[h] = req.headers[h] as string;
      }
      const proxyReq = transport.request(
        target,
        { method: req.method, headers },
        (proxyRes) => {
          const passHeaders = [
            'content-type', 'content-length', 'content-range', 'accept-ranges',
            'etag', 'last-modified', 'cache-control',
          ];
          for (const h of passHeaders) {
            if (proxyRes.headers[h]) res.setHeader(h, proxyRes.headers[h]);
          }
          // helmet's defaults would stop other origins from embedding the file
          res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
          res.removeHeader('X-Frame-Options');
          res.removeHeader('Content-Security-Policy');
          res.status(proxyRes.statusCode);
          proxyRes.pipe(res);
          proxyRes.on('end', resolve);
          proxyRes.on('error', reject);
        },
      );
      proxyReq.on('error', reject);
      proxyReq.end();
    });
  }

  // Handle multipart/form-data
  async processMultipartForm(req: Request, res: Response) {
    return new Promise((resolve, reject) => {
      upload.any()(req, res, (err) => {
        if (err) {
          const errorMessage =
            err instanceof multer.MulterError
              ? `File too large: ${err.message}`
              : `Error processing form data: ${err.message}`;
          return reject(new BadRequestException(errorMessage));
        }

        resolve({ files: req.files, data: req.body });
      });
    });
  }

  // Prepare FormData for Axios call
  prepareFormData(reqObject: any): FormData {
    const formData = new FormData();

    // Check if there are files to process
    if (reqObject.files && reqObject.files.length > 0) {
      reqObject.files.forEach((file: any) => {
        // Append each file to the formData, using the fieldname and file details
        formData.append(file.fieldname, file.buffer, {
          filename: file.originalname,
          contentType: file.mimetype,
        });
      });
    }

    // Append other form data (e.g., text fields)
    if (reqObject.data) {
      Object.keys(reqObject.data).forEach((key) => {
        // Multer parses the multipart body well after the inbound scrub in
        // `use()`, so a client-supplied role flag would otherwise survive as a
        // form field. These names are reserved; the middleware asserts them on
        // the query string only.
        if (isReservedFlagKey(key)) {
          return;
        }
        formData.append(key, reqObject.data[key]);
      });
    }

    return formData;
  }

  // Detect file type based on endpoint configuration
  private detectFileType(reqUrl: string): string | null {
    const fromDefaults = ENDPOINT_FILE_TYPE_DEFAULTS[reqUrl];
    if (fromDefaults) {
      return fromDefaults;
    }
    const endpointConfig =
      this.configService.get<string>('FILE_TYPE_ENDPOINTS') || '';
    const endpointMap = this.parseEndpointConfig(endpointConfig);

    return endpointMap[reqUrl] || null;
  }

  // Parse endpoint configuration string
  private parseEndpointConfig(configString: string) {
    const endpoints = {};
    if (!configString.trim()) return endpoints;

    configString.split(',').forEach((mapping) => {
      const parts = mapping.split(':');
      if (parts.length >= 2) {
        const [type, endpoint] = parts;
        endpoints[endpoint.trim()] = type.trim();
      }
    });
    return endpoints;
  }

  getMicroserviceUrl(url: string): string | undefined {
    // Mapping of URL prefixes to their corresponding service configuration keys
    const serviceMapping: { [key: string]: string } = {
      '/user': 'USER_SERVICE',
      '/event-service': 'EVENT_SERVICE',
      '/todo': 'TODO_SERVICE',
      '/notification-templates': 'NOTIFICATION_SERVICE',
      '/notification': 'NOTIFICATION_SERVICE',
      '/queue': 'NOTIFICATION_SERVICE',
      '/v1/tracking': 'TRACKING_SERVICE',
      '/api/v1/attendance': 'ATTENDANCE_SERVICE',
      '/prathamservice/v1': 'PRATHAM_SERVICE',
      '/opportunity-service': 'OPPORTUNITY_SERVICE',
      '/lms-service/v1': 'LMS_SERVICE',
      '/assessment/v1': 'SHIKSHA_ASSESSMENT_SERVICE',
      '/aspirespecific': 'USER_SPECIFIC_SERVICE',

      //sunbird knowlg and inquiry
      '/api/question': 'ASSESSMENT_SERVICE',
      '/action/question': 'ASSESSMENT_SERVICE',
      '/action/questionset': 'ASSESSMENT_SERVICE',
      '/api/channel': 'CONTENT_SERVICE',
      '/api/framework': 'TAXONOMY_SERVICE',
      '/action/composite': 'SEARCH_SERVICE',
      '/action/object': 'TAXONOMY_SERVICE',
      '/api/object': 'TAXONOMY_SERVICE',
      '/action/asset': 'CONTENT_SERVICE',
      '/action/content': 'CONTENT_SERVICE',
      '/api/content': 'CONTENT_SERVICE',
      '/action/license': 'CONTENT_SERVICE',
      '/action/collection': 'CONTENT_SERVICE',
      '/api/course/': 'CONTENT_SERVICE',
    };

    // Iterate over the mapping to find the correct service based on the URL prefix
    for (const [prefix, serviceKey] of Object.entries(serviceMapping)) {
      if (url.startsWith(prefix)) {
        return this.configService.get(serviceKey);
      }
    }

    // Return undefined if no matching service is found
    return undefined;
  }

  matchUrl(url) {
    for (let i = 0; i < regexPatterns.length; i++) {
      if (regexPatterns[i].test(url)) {
        return urlPatterns[i];
      }
    }
    return null;
  }

  /**
   * @description
   * Set of methods which checks for certain condition on URL
   * @since release-3.1.0
   */
  urlChecks = {
    PRIVILEGE_CHECK: async (
      resolve,
      reject,
      req,
      privilegesForURL,
      REQ_URL,
    ) => {
      const privilegeOfTenant: any =
        await this.permissionService.getUserPrivilegesForTenant(
          req.userId,
          req.headers['tenantid'],
        );

      if (privilegeOfTenant == undefined || privilegeOfTenant == null) {
        this.middlewareLogger.log(
          `PRIVILEGE_CHECK rejected: route=${REQ_URL} method=${req.method} userId=${req.userId} tenantId=${req.headers['tenantid']} reason=lookup returned null/undefined requiredPrivileges=${JSON.stringify(privilegesForURL)}`,
        );
        return reject("User doesn't have appropriate privilege");
      }

      if (privilegeOfTenant.name == 'UnauthorizedException') {
        this.middlewareLogger.log(
          `PRIVILEGE_CHECK rejected: route=${REQ_URL} method=${req.method} userId=${req.userId} tenantId=${req.headers['tenantid']} reason=UnauthorizedException from lookup requiredPrivileges=${JSON.stringify(privilegesForURL)}`,
        );
        return reject("User doesn't have appropriate privilege");
      }
      const isAuthorized = privilegesForURL.some((permission: string) =>
        privilegeOfTenant?.includes(permission),
      );
      if (isAuthorized) {
        return resolve(true);
      }
      this.middlewareLogger.log(
        `PRIVILEGE_CHECK rejected: route=${REQ_URL} method=${req.method} userId=${req.userId} tenantId=${req.headers['tenantid']} requiredPrivileges=${JSON.stringify(privilegesForURL)} userPrivileges=${JSON.stringify(privilegeOfTenant)}`,
      );
      return reject("User doesn't have appropriate privilege");
    },

    /**
     * @param  {Callback} resolve     - Callback to `isAllowed` function promise object
     * @param  {Callback} reject      - Callback to `isAllowed` function promise object
     * @param  {Object} req           - API request object
     * @param  {Array} rolesForURL    - Array of roles defined for incoming API
     * @access Private
     * @description - Function to check session roles and defined roles are having one in common
     * @since - release-3.1.0
     */
    ROLE_CHECK: async (resolve, reject, req, rolesForURL, REQ_URL) => {
      const rolesOfTenant: any =
        await this.permissionService.getUserRolesForTenant(
          req.userId,
          req.headers['tenantid'],
        );
      if (rolesOfTenant == undefined || rolesOfTenant == null) {
        this.middlewareLogger.log(
          `ROLE_CHECK rejected: route=${REQ_URL} method=${req.method} userId=${req.userId} tenantId=${req.headers['tenantid']} reason=lookup returned null/undefined (no roles resolved for this user+tenant) requiredRoles=${JSON.stringify(rolesForURL)}`,
        );
        return reject("User doesn't have appropriate privilege");
      }
      if (rolesOfTenant.name == 'UnauthorizedException') {
        this.middlewareLogger.log(
          `ROLE_CHECK rejected: route=${REQ_URL} method=${req.method} userId=${req.userId} tenantId=${req.headers['tenantid']} reason=UnauthorizedException from lookup requiredRoles=${JSON.stringify(rolesForURL)}`,
        );
        return reject("User doesn't have appropriate privilege");
      }

      const isAuthorized =
        rolesForURL.filter((role: string) => rolesOfTenant?.includes(role))
          .length > 0;

      if (isAuthorized) {
        return resolve(true);
      }
      this.middlewareLogger.log(
        `ROLE_CHECK rejected: route=${REQ_URL} method=${req.method} userId=${req.userId} tenantId=${req.headers['tenantid']} requiredRoles=${JSON.stringify(rolesForURL)} userRoles=${JSON.stringify(rolesOfTenant)}`,
      );
      return reject("User doesn't have appropriate roles");
    },
    /**
     * @param  {Callback} resolve     - Callback to `isAllowed` function promise object
     * @param  {Callback} reject      - Callback to `isAllowed` function promise object
     * @param  {Object} req           - API request object
     * @access Private
     * @description - Function to check user belongs to the requested tenant.
     * @since - release-3.1.0
     */
    DATA_TENANT: async (resolve, reject, req) => {
      const isValidUserTenantRelation =
        await this.dataValidationService.checkUserTenantValidation(
          req.body.userId,
          req.headers['tenantid'],
        );
      if (isValidUserTenantRelation) {
        return resolve(true);
      }
      return reject(
        'Data requested for processing is not valid, please insure you have passesd correct userId and related tenantId, contextId',
      );
    },
    /**
     * @param  {Callback} resolve     - Callback to `isAllowed` function promise object
     * @param  {Callback} reject      - Callback to `isAllowed` function promise object
     * @param  {Object} req           - API request object
     * @access Private
     * @description - Function to check user is member of requested context.
     * @since - release-3.1.0
     */
    DATA_CONTEXT: async (resolve, reject, req) => {
      const isValidUserContextRelation =
        await this.dataValidationService.checkUserCohortValidation(
          req.body.userId,
          req.body.contextId,
        );
      if (isValidUserContextRelation) {
        return resolve(true);
      }
      return reject(
        'Data requested for processing is not valid, please insure you have passesd correct userId and related tenantId, contextId',
      );
    },
    /**
     * @param  {Callback} resolve     - Callback to `isAllowed` function promise object
     * @param  {Callback} reject      - Callback to `isAllowed` function promise object
     * @param  {Object} req           - API request object
     * @access Private
     * @description - Function to check requested context is in the requested tenant.
     * @since - release-3.1.0
     */
    DATA_TENANT_CONTEXT: async (resolve, reject, req) => {
      // Was a copy of DATA_CONTEXT and called checkUserCohortValidation, making it
      // indistinguishable from that check. Now validates what its name says: that
      // the requested context belongs to the requested tenant. No route currently
      // declares this check, so correcting it cannot regress live traffic.
      const isValidUserContextRelation =
        await this.dataValidationService.checkCohortTenantValidation(
          req.body.contextId,
          req.headers['tenantid'],
        );
      if (isValidUserContextRelation) {
        return resolve(true);
      }
      return reject(
        'Data requested for processing is not valid, please insure you have passesd correct userId and related tenantId, contextId',
      );
    },
  };

  /**
   * @param  {Object} req             - Request Object
   * @param  {Object} res             - Response Object
   * @param  {Function} next          - Function for next middleware
   * @param  {Array} checksToExecute  - Array of methods (checks; defined in urlChecks object)
   * @description
   * 1. Array of methods executed by promise
   * 2. On success; API is allowed
   * 3. On error; 403 Forbidden response is sent
   * @since release-4.1.0
   */
  executeChecks = async (req, res, next, checksToExecute) => {
    try {
      if (checksToExecute.length == 0) {
        const response = await this.forwardRequest(req, res);
        return res.json(response);
      }
      await Promise.allSettled(checksToExecute).then(
        async (promiseRes: any) => {
          if (promiseRes) {
            let _isRejected = promiseRes.find((o) => o.status === 'rejected');
            if (_isRejected) {
              this.middlewareLogger.log(
                `msg: ${_isRejected.reason},
              reqPath: ${req.path},
              reqOriginalUrl: ${req.originalUrl},
              method: ${req.method}`,
              );
              return APIResponse.error(
                res,
                'api.middleware',
                null,
                _isRejected.reason,
                HttpStatus.FORBIDDEN,
              );
            } else {
              const response = await this.forwardRequest(req, res);
              return res.json(response);
            }
          }
        },
      );
    } catch (error) {
      //If API is not whitelisted
      this.middlewareLogger.log(
        `msg: 'SHIKSHA_API_WHITELIST: URL not whitelisted',
      reqPath: ${req.path},
      reqOriginalUrl: ${req.originalUrl},
      method: ${req.method}`,
      );
      return APIResponse.error(
        res,
        'api.middleware',
        null,
        error.message,
        HttpStatus.FORBIDDEN,
      );
    }
  };
}
