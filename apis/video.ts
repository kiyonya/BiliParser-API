import z from "zod";
import BiliVideoParser from "../services/video-parser";
import SharedData from "../shared/data";
import { RouteHandler, BadRequestError } from "./api";
import { BiliTypes } from "../types/bili";
import { Schema } from "../shared/schema";
import { AppContext } from "../types/app";
import { AppHeaders } from "../shared/headers";

export class VideoAPI extends RouteHandler {

    private _parser: BiliVideoParser | null = null
    private getParser(ctx: AppContext) {
        return this._parser ??= new BiliVideoParser(ctx)
    }

    private readonly paramSchema = z.object({
        type: z.enum(["video", "full", "info", "json", "url"]).default("video"),
        cdn: z.string().optional(),
        qn: z.coerce.number().optional().default(112),
        format: z.enum(['mp4', 'dash']).default('mp4'),
        platform: z.enum(['html5', 'pc', 'app']).default('html5'),
        allocation: z.string().optional(),
        url: this.utils.zodBiliUrl([SharedData.URLPatterns.BILI_VIDEO, SharedData.URLPatterns.B23_TV], "url must be a bilibili video page or b23.tv short link").optional(),
        id: z.string().optional(),
        p: z.coerce.number().nonnegative().int().default(1).transform(p => p === 0 ? 1 : p)
    })
        .transform(this.utils.zodBiliVideoIdTransformer)
        .superRefine((args, ctx) => {
            if (!args.videoId) {
                ctx.addIssue("cannot resolve video id: no valid url, bvid or avid was provided, so the video cannot be parsed")
            }
        })

    private async parseVideoInfo(ctx: AppContext, videoId: BiliTypes.BVideoId): Promise<BiliTypes.RES.Video.VideoInfo> {
        const infoKey = videoId.type === 'bvid' ? ctx.appCacheKey.videoInfoBv(videoId.id) : ctx.appCacheKey.videoInfoAv(videoId.id)
        let videoInfo = await this.getSchemaValidData(await ctx.appCache.getCache<BiliTypes.RES.Video.VideoInfo>(infoKey), Schema.videoInfoSchema)

        if (!videoInfo) {
            const parser = this.getParser(ctx)
            videoInfo = await this.getSchemaValidData(await parser.getVideoInfo(videoId), Schema.videoInfoSchema, true)
            const setCacheTasks: Promise<void>[] = []
            if (videoInfo.bvid) {
                setCacheTasks.push(ctx.appCache.setCache(ctx.appCacheKey.videoInfoBv(videoInfo.bvid), videoInfo, { ttl: ctx.config.BILI_VIDEO_INFO_CACHE_TIME }))
            }
            if (videoInfo.aid) {
                setCacheTasks.push(ctx.appCache.setCache(ctx.appCacheKey.videoInfoAv(videoInfo.aid), videoInfo, { ttl: ctx.config.BILI_VIDEO_INFO_CACHE_TIME }))
            }
            await Promise.allSettled(setCacheTasks)
        }
        return videoInfo
    }

    private async parseVideoStream(ctx: AppContext, videoId: BiliTypes.BVideoId, cid: number, qn: number, platform: BiliTypes.RES.Video.VideoPlayPlatform, format: BiliTypes.RES.Video.VideoPlayFormat): Promise<BiliTypes.RES.Video.PlayURL | BiliTypes.RES.Video.PlayDash> {
        const cacheKey = ctx.appCacheKey.videoPlayUrl(cid, qn, platform, format)

        let videoPlay = await this.getSchemaValidData(await ctx.appCache.getCache<BiliTypes.RES.Video.PlayURL | BiliTypes.RES.Video.PlayDash>(cacheKey), Schema.videoPlaySchema)

        if (!videoPlay) {
            const parser = this.getParser(ctx)
            videoPlay = await this.getSchemaValidData(await parser.getVideoPlayUrl(videoId, cid, qn, platform, format as any) as BiliTypes.RES.Video.PlayDash | BiliTypes.RES.Video.PlayURL, Schema.videoPlaySchema, true)

            const duration = videoPlay?.duration ?? 0
            let videoBufferTimeS: number
            if (duration < 60 * 10) {
                videoBufferTimeS = 60
            }
            else if (duration < 3600) {
                videoBufferTimeS = Math.min(duration * 0.1, 10 * 60)
            }
            else {
                videoBufferTimeS = Math.min(duration * 0.05, 20 * 60)
            }
            const videoExpirationS = videoPlay.urlExpirationAt - videoBufferTimeS
            const now = Math.floor(Date.now() / 1000)
            const ttl = Math.max(0, Math.min(ctx.config.BILI_VIDEO_PLAYURL_CACHE_TIME, videoExpirationS - now))

            const realQnCacheKey = ctx.appCacheKey.videoPlayUrl(cid, videoPlay.realQuality, platform, format)

            await Promise.allSettled([
                ctx.appCache.setCache<BiliTypes.RES.Video.PlayURL | BiliTypes.RES.Video.PlayDash>(cacheKey, videoPlay, { ttl: ttl, cacheAt: now }),
                ctx.appCache.setCache<BiliTypes.RES.Video.PlayURL | BiliTypes.RES.Video.PlayDash>(realQnCacheKey, videoPlay, { ttl: ttl, cacheAt: now }),
            ])
        }

        return videoPlay
    }

    private async parseVideoFull(ctx: AppContext, videoId: BiliTypes.BVideoId, p: number, qn: number, platform: BiliTypes.RES.Video.VideoPlayPlatform, format: BiliTypes.RES.Video.VideoPlayFormat): Promise<BiliTypes.RES.Video.Video> {
        const videoInfo = await this.parseVideoInfo(ctx, videoId)
        if (p > videoInfo.parts.length) {
            throw new Error(`video part is out of bounds,max ${videoInfo.parts.length},given ${p}.make sure you provide part in range`)
        }
        const part = videoInfo.parts.filter((w) => w.page === p)[0]
        if (!part) {
            throw new Error(`cannot get target video part with part ${p}`)
        }
        const cid = part.cid
        const videoStream = await this.parseVideoStream(ctx, videoId, cid, qn, platform, format)
        const video: BiliTypes.RES.Video.Video = {
            ...videoInfo,
            play: videoStream
        }
        ctx.header(AppHeaders.VIDEO_CID, String(cid))
        ctx.header(AppHeaders.VIDEO_PART, String(p))
        return video

    }

    public override async doHandle(ctx: AppContext): Promise<Response> {
        const url = new URL(ctx.req.url)

        const parmas = await this.paramSchema.safeParseAsync({
            type: url.searchParams.get('type') || undefined,
            platform: url.searchParams.get('platform') || undefined,
            format: url.searchParams.get("format") || undefined,
            cdn: url.searchParams.get('cdn') || undefined,
            qn: url.searchParams.get('qn') || undefined,
            id: ctx.req.param("id") || url.searchParams.get('bvid') || url.searchParams.get("avid") || undefined,
            url: url.searchParams.get('url') || undefined,
            p: ctx.req.param("p") || url.searchParams.get('p') || undefined,
            allocation: url.searchParams.get("allocation") || undefined
        })

        if (!parmas.success) {
            throw new BadRequestError(parmas.error.issues[0]?.message ?? "invalid params")
        }
        let { type, platform, cdn, qn, format, allocation, p } = parmas.data

        if (!ctx.config.IS_SERVER_LOGIN && format === 'dash' && platform === 'html5') {
            throw new BadRequestError("Your request is fine, but when the platform is html5 and the format is dash, the server must be logged in. The current server is running offline, so please try changing the platform to app or pc.")
        }

        const videoId = parmas.data.videoId!
        ctx.header(AppHeaders.VIDEO_ID, `${videoId.type},${videoId.id}`)

        if (type === 'info') {
            const info = await this.parseVideoInfo(ctx, videoId)
            return ctx.jsonResp<BiliTypes.RES.Video.VideoInfo>("Success", 200, info)
        }
        else {
            const result = await this.parseVideoFull(ctx, videoId, p, qn, platform, format)
            if (result.play.isDash) {
                result.play.dash = this.utils.switchDashCDN(ctx, result.play.dash, cdn, allocation)
            }
            else {
                result.play.url = this.utils.switchVideoCDN(ctx, result.play.url, cdn, allocation)
                result.play.backupUrl = result.play.backupUrl.map(i => this.utils.switchVideoCDN(ctx, i, cdn, allocation))
            }
            if (result.play.isDash) {
                return ctx.jsonResp<BiliTypes.RES.Video.Video>("Success", 200, result)
            }
            else {
                switch (type) {
                    case 'full':
                    case 'json':
                        return ctx.jsonResp<BiliTypes.RES.Video.Video>("Success", 200, result)
                    case "video":
                    default:
                        return this.createVideoRedirectResponse(ctx, result as BiliTypes.RES.Video.Video<BiliTypes.RES.Video.PlayURL>)
                    case 'url':
                        const url = result.play.url
                        return ctx.text(url, 200)
                }
            }
        }
    }

    private createVideoRedirectResponse(ctx: AppContext, video: BiliTypes.RES.Video.Video<BiliTypes.RES.Video.PlayURL>): Response {
        const target = video.play.url
        const reqUa = ctx.req.header("User-Agent")
        if (reqUa && reqUa.toLowerCase().indexOf("discordbot") >= 0) {
            //discord
            const title = video.title
            const cover = video.pic.replace("http://","https://")
            const desc = video.desc.length > 300 ? video.desc.slice(0,300) + "..." : video.desc
            const html = `
                <!DOCTYPE html>
                <html lang="en">
                <head>
                <title>${title}</title>
                <meta name="referrer" content="no-referrer">
                <meta content="BiliParser API - Nekocha" property="og:site_name" />
                <meta content="zh_CN" property="og:locale" />
                <meta property="og:type" content="video.other" />
                <meta content="${title}" property="og:title" />
                <meta content="${desc}" property="og:description" />
                <meta content="${cover}" property="og:image" />
                <meta content="${title}" property="og:image:alt" />
                <meta property="og:image:width" content="1200" />
                <meta property="og:image:height" content="630" />
                <meta name="twitter:card" content="summary_large_image">
                </head>
                <body></body>
                </html>`
            return ctx.html(html, 200)
        }
        return ctx.html(target, 302, {
            Location: target
        })
    }

}
