import { Handler, Hono, Next } from "hono";
import { AppContext, AppLocation, APIResponse, AppFetch, FetchOptions } from "./types/app";
import { BaseAPI } from "./apis/base";
import { VideoCDNAPI } from "./apis/cdn";
import { CookieAPI } from "./apis/cookie";
import { IpRegionAPI } from "./apis/biliip";
import { VideoAPI } from "./apis/video";
import { DanmakuAPI } from "./apis/danmaku";
import { SubtitleAPI } from "./apis/subtitle";
import { CoverAPI } from "./apis/cover";
import { LiveAPI } from "./apis/live";
import { ArchieveAPI } from "./apis/archieve";
import { FavListAPI } from "./apis/favlist";
import { SearchAPI } from "./apis/search";
import { AppConfig } from "./utils/app-config";
import { AppCache, AppCacheKey, AppCacheLayer } from "./utils/app-cache";
import z from "zod";
import { RouteHandler } from "./apis/api";
import { BiliAntiBotException } from "./shared/excption";

export const API_VERSION = "8.5.1"

const DEFAULT_HEADERS: Record<string, string> = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS, PUT, DELETE, HEAD',
    "Access-Control-Allow-Credentials": 'true',
    'X-Nekocha': "isn't nekocha cute??",
    'X-API-Version': API_VERSION
}

export type AppMiddlewareFunction = (ctx: AppContext, next: Next) => Promise<void> | void
export type RequestResult = { successGetResponse: true, response: Response } | { successGetResponse: false, error: Error }

export function toHono<T extends RouteHandler>(api: new (...args: any[]) => T, ...args: any[]): Handler {
    const honoHandler: Handler = async (c, _next) => {
        const instance: T = new api(...args)
        const ctx = c as unknown as AppContext
        return instance.handle(ctx)
    }
    return honoHandler
}

export interface createAppOptions {
    fetchFactory?: (ctx: AppContext) => typeof fetch,
    locationFactory?: (ctx: AppContext) => AppLocation,
    deferFactory?: (ctx: AppContext) => ((p: Promise<unknown>) => void | Promise<void>),
    // shouldResponseCache?: (ctx: AppContext, status: number) => boolean
    // setResponseCacheHeaders?: (ctx: AppContext, maxage: number) => Record<string, string>
    appCacheLayerFactory?: (ctx: AppContext) => AppCacheLayer[] | Promise<AppCacheLayer[]>
    middlewares?: AppMiddlewareFunction[],
    config?: AppConfig
}

export function createApp(createAppOptions: createAppOptions = {}) {
    const { fetchFactory, locationFactory, deferFactory, middlewares, config, appCacheLayerFactory } = createAppOptions
    const app = new Hono()
    app.use(async (c, next) => {
        const ctx = c as unknown as AppContext
        if (!ctx.config) {
            ctx.config = config || new AppConfig(ctx.env)
        }
        ctx.jsonResp = <Data = any>(message: string, code: number, data: Data, schema?: z.ZodType<Data>): Response => {
            if (schema) {
                const parsed = schema.safeParse(data)
                if (!parsed.success) {
                    throw new Error(`response validation failed: ${parsed.error.message}`)
                }
                data = parsed.data
            }
            const response: APIResponse<Data> = {
                code: code,
                message: message ?? "",
                data: data,
            }
            const responseJson: Response = ctx.json(response, code as any)
            return responseJson
        }
        const cacheLayers = appCacheLayerFactory ? await appCacheLayerFactory(ctx) : []
        ctx.appCache = new AppCache(ctx, cacheLayers)
        ctx.appCacheKey = new AppCacheKey(ctx)
        ctx.appFetch = createAppFetch(ctx, fetchFactory?.(ctx) || fetch)
        ctx.appLocation = locationFactory?.(ctx) || {}
        ctx.defer = deferFactory?.(ctx) ||
            async function (p) {
                try {
                    await p
                } catch (error) { }
            }
        ctx.isInit = true
        await next()
    })

    app.use(async (ctx, next) => {
        if (!(ctx as unknown as AppContext).isInit) {
            throw new Error("cannot create server because context not init")
        }
        await next()
    })

    // app.use(async (c, next) => {
    //     await next()
    //     const ctx = c as unknown as AppContext
    //     const res = ctx.res
    //     const headers = ctx.res.headers;
    //     const status = ctx.res.status
    //     //默认配置不启用
    //     const isCacheEnable = ctx.config.ENABLE_RESPONSE_CACHING
    //     if (!isCacheEnable) {
    //         headers.set("cache-control", "no-store")
    //         return
    //     }
    //     const cacheHeader = headers.get("cache-control")
    //     if (cacheHeader) { return }
    //     const maxCacheTime = ctx.config.RESPONSE_MAX_CACHE_TIME
    //     const shouldCache = Boolean(isCacheEnable && maxCacheTime > 0 && !res.bodyUsed && shouldResponseCache!==undefined && shouldResponseCache(ctx, status))

    //     if (shouldCache) {
    //         const appCache = ctx.appCache
    //         const nowS = Math.floor(Date.now() / 1000)
    //         const minExpirationTime = appCache.minExpirationTime
    //         const maxCacheExpiration = nowS + maxCacheTime
    //         const maxExpiration = Math.min(maxCacheExpiration, minExpirationTime)
    //         const maxAge = Math.min(Math.max(0, Math.floor(maxExpiration - nowS)), maxCacheTime)
    //         //set-header
    //         if (setResponseCacheHeaders) {
    //             const extraHeaders = setResponseCacheHeaders(ctx, maxAge)
    //             for (const [k, v] of Object.entries(extraHeaders)) {
    //                 headers.set(k, v)
    //             }
    //         }
    //         else {
    //             headers.set("cache-control", `public, max-age=${maxAge}`)
    //         }
    //     }
    //     if (!headers.has("cache-control")) {
    //         headers.set("cache-control", "no-store")
    //     }
    // })

    if (middlewares && middlewares.length) {
        for (const func of middlewares) {
            app.use(async (c, next) => {
                const ctx = c as unknown as AppContext
                await func(ctx, next)
            })
        }
    }

    app.use(async (ctx, next) => {
        for (const [k, v] of Object.entries(DEFAULT_HEADERS)) {
            ctx.header(k, v)
        }
        await next()
        const cache = (ctx as unknown as AppContext).appCache
        if (cache) {
            for (const [k, v] of Object.entries(cache.cacheHeaders)) {
                ctx.res.headers.set(k, v)
            }
        }
        if (!ctx.res.headers.has("cache-control")) {
            ctx.res.headers.set('cache-control', 'no-store, no-cache')
        }
    })

    app.get('/', toHono(BaseAPI))
    app.get('/cdn', toHono(VideoCDNAPI))
    app.get('/cookie', toHono(CookieAPI))
    app.get('/ipregion', toHono(IpRegionAPI))
    app.get('/video/:id?/:p?', toHono(VideoAPI))
    //alia
    app.get('/v/:id?/:p?', toHono(VideoAPI))
    app.get('/danmaku/:id?/:p?', toHono(DanmakuAPI))
    app.get('/subtitle/:id?/:p?', toHono(SubtitleAPI))
    app.get('/cover/:id?', toHono(CoverAPI))
    app.get('/live/:roomId?', toHono(LiveAPI))
    //alia
    app.get('/l/:roomId?', toHono(LiveAPI))
    app.get('/user/archieve/:mid?/:sid?', toHono(ArchieveAPI))
    app.get('/user/fav/:fid?', toHono(FavListAPI))
    app.get('/search/:type?', toHono(SearchAPI))

    return app
}
/**
 * @deprecated
 */
export function createServer(createServerOptions: createAppOptions = {}) {
    return createApp(createServerOptions)
}

export function createAppFetch(ctx: AppContext, fetchImplement: typeof fetch = fetch,stopWhenAntiBot = true): AppFetch {
    const config = ctx.config
    function appFetch(request: Request, options?: FetchOptions): Promise<Response>
    function appFetch(url: string | URL, init?: RequestInit, options?: FetchOptions): Promise<Response>
    async function appFetch(
        urlOrRequest: string | URL | Request,
        initOrOptions?: RequestInit | FetchOptions,
        maybeOptions?: FetchOptions
    ): Promise<Response> {
        let url: string | URL
        let init: RequestInit | undefined
        let options: FetchOptions | undefined

        if (urlOrRequest instanceof Request) {
            url = urlOrRequest.url
            init = {
                method: urlOrRequest.method,
                headers: urlOrRequest.headers,
                signal: urlOrRequest.signal
            }
            if (urlOrRequest.body) { init.body = urlOrRequest.body }
            options = initOrOptions as FetchOptions | undefined
        } else {
            url = urlOrRequest
            init = initOrOptions as RequestInit | undefined
            options = maybeOptions
        }

        const {
            retries = config.FETCH_MAX_RETRIES,
            timeout = config.FETCH_TIMEOUT,
            initialDelay = 1000,
            maxDelay = 30000,
            backoffFactor = 2,
            retryCondition = (response: Response) => {
                return response.status >= 500 || response.status === 429
            }
        } = options || {}

        const makeRequest = async (): Promise<RequestResult> => {
            try {
                const signal = init?.signal ?? AbortSignal.timeout(timeout)
                const response = await fetchImplement(url, {
                    ...init,
                    signal: signal
                })
                return { successGetResponse: true, response: response }
            } catch (error) {
                if (error instanceof Error) {
                    return { successGetResponse: false, error: error }
                }
                return {
                    successGetResponse: false, error: new Error(error ? String(error) : 'request failed')
                }
            }
        }

        let lastError: Error | null = null
        let delay = initialDelay
        for (let attempt = 1; attempt <= retries; attempt++) {
            const result = await makeRequest()
            if (result.successGetResponse) {
                const response = result.response
                //出现412说明触发b站风控，抛出异常终止请求
                if(stopWhenAntiBot && response.status === 412){
                    throw new BiliAntiBotException()
                }
                const isResponseNeedRetry = retryCondition(response)
                if (!isResponseNeedRetry) {
                    return response
                }
                else {
                    lastError = new Error(`request failed with code:${response.status}`)
                }
            }
            else {
                const error = result.error
                lastError = error
            }
            if (attempt === retries) {
                break
            }
            const jitter = Math.random() * 0.3 * delay
            await new Promise(resolve => setTimeout(resolve, delay + jitter))
            delay = Math.min(delay * backoffFactor, maxDelay)
        }

        throw (lastError instanceof Error) ? lastError : new Error("request failed")
    }
    return appFetch
}