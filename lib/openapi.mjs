import manifest from '../package.json' with { type: 'json' };

const genreArray = { type: 'array', minItems: 0, maxItems: 12, items: { type: 'string', minLength: 1, maxLength: 40 } };
const changeProperties = { genres: genreArray, reset: { type: 'boolean' }, expectedGenres: { ...genreArray, minItems: 0 } };
const imageHash = { type:'string', pattern:'^[0-9a-f]{64}$' };
const imageRows = { type:'object', required:['rows'], properties:{rows:{
  type:'array', minItems:1,maxItems:64,items:{type:'object', required:['id','photos'],properties:{
    id:{type:'string'},cover:imageHash,photos:{type:'array', maxItems:64,items:{
      type:'object',required:['name','hash'],properties:{name:{type:'string'},hash:imageHash}
    }}
  }}
}}};
export const openapi = {
  openapi: '3.1.0', info: { title: '幕间 · 本地片库调试 API', version: manifest.version, description: '调试令牌默认只读且仅限本机。管理员可在「服务与网络」另行开启可信局域网直连，使用私有 IPv4 或 IPv6 ULA 地址。classify 可读片库/任务状态/文档、修改分类和编辑单片资料；write 另可扫描、导入资料和同步图片。不允许管理账号、读取评论或执行任意代码。' },
  servers: [{ url: 'http://127.0.0.1:3210' }], security: [{ debugToken: [] }],
  components: { securitySchemes: { debugToken: { type: 'http', scheme: 'bearer' } } },
  paths: Object.fromEntries([
    ['/api/admin/image-sync','get','图片同步协议和单图限制（仅管理员会话或 write）',null],
    ['/api/admin/image-sync/plan','post','检查影片和 SHA-256 摘要，返回缺少的文件',imageRows],
    ['/api/admin/image-sync/file','post','上传缺少的单张 JPEG、PNG 或 WebP 图片，不提交关联',null],
    ['/api/admin/image-sync/commit','post','校验已保存图片，只更新对应封面与演员头像',imageRows],
    ['/api/admin/diagnostics', 'get', '读取运行诊断', null],
    ['/api/admin/audit', 'get', '读取脱敏操作审计（最近 100 条）', null],
    ['/api/library', 'get', '读取脱敏电影资料和来源概览（不含视频/图片链接、文件路径、账号偏好和收藏）', null],
    ['/api/job', 'get', '读取扫描/同步任务状态', null],
    ['/api/sync', 'post', '触发扫描（需要 write 令牌）', { type: 'object', properties: { sourceId: { type: 'string' } }, additionalProperties: false }],
    ['/api/movies/{id}/match', 'post', '根据片名搜索 TMDB 候选资料（向 TMDB 发送片名）', { type: 'object', properties: { query: { type: 'string' } }, additionalProperties: false }],
    ['/api/movies/{id}/enrich', 'post', '确认 TMDB 候选并导入电影资料（需要 write 令牌）', { type: 'object', properties: { tmdbId: { type: 'integer' } }, required: ['tmdbId'], additionalProperties: false }],
    ['/api/movies/{id}/genres', 'post', '修改/恢复单片分类（classify 或 write 令牌，expectedGenres 可防止覆盖并发修改）', { type: 'object', properties: changeProperties, anyOf: [{ required: ['genres'] }, { required: ['reset'], properties: { reset: { const: true } } }], additionalProperties: false }],
    ['/api/movies/genres/batch', 'post', '批量预览/提交分类；默认 dryRun=true，最多 100 部，整批校验后提交', { type: 'object', properties: { dryRun: { type: 'boolean', default: true }, updates: { type: 'array', minItems: 1, maxItems: 100, items: { type: 'object', properties: { id: { type: 'string' }, ...changeProperties }, required: ['id'], additionalProperties: false } } }, required: ['updates'], additionalProperties: false }],
  ].map(([url, method, summary, schema]) => [url, { [method]: { summary,
    ...(url.includes('{id}') ? { parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }] } : {}),
    ...(url==='/api/admin/image-sync/file'?{
      parameters:['kind','id','hash'].map(name=>({name,in:'query',required:true,
        schema:name==='hash'?imageHash:name==='kind'?{type:'string',enum:['covers','actors']}:{type:'string'}})),
      requestBody:{required:true,content:{'application/octet-stream':{schema:{type:'string',format:'binary'}}}}
    }:{}),
    ...(schema ? { requestBody: { required: true, content: { 'application/json': { schema } } } } : {}),
    responses: { 200: { description: '成功' }, 202: { description: '任务已开始' }, 400: { description: '参数或来源错误' }, 401: { description: '未认证或令牌失效' }, 403: { description: '权限不足' }, 409: { description: 'expectedGenres 与当前分类不同，请重新读取' } },
  } }]))
};
