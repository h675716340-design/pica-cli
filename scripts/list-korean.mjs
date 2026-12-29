// 只读清单：收集哔咔韩漫/全彩标题，不下载任何图片内容。
// 账号密码只从环境变量读（GitHub secrets 注入），绝不打印。
import { createHmac } from 'node:crypto'
import fs from 'node:fs'

const account = process.env.PICA_ACCOUNT
const password = process.env.PICA_PASSWORD
if (!account || !password) {
    console.error('缺少 PICA_ACCOUNT / PICA_PASSWORD 环境变量')
    process.exit(1)
}

const headersBase = JSON.parse(
    fs.readFileSync('src/data/headers.json', 'utf8')
)
// secret key 与 src/sdk.ts 保持一致：优先环境变量，否则从 sdk.ts 提取默认值
let secretKey = process.env.PICA_SECRET_KEY
if (!secretKey) {
    const sdk = fs.readFileSync('src/sdk.ts', 'utf8')
    const m = sdk.match(/PICA_SECRET_KEY\s*=\s*\n?\s*process\.env\.PICA_SECRET_KEY\s*\|\|\s*\n?\s*'([^']+)'/)
    if (!m) {
        console.error('无法从 src/sdk.ts 提取 secret key')
        process.exit(1)
    }
    secretKey = m[1]
}

const BASE = 'https://picaapi.picacomic.com/'
let token = ''
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function request(method, url, data) {
    let lastErr
    for (let attempt = 0; attempt < 3; attempt++) {
        try {
            const timestamp = String(Date.now()).slice(0, -3)
            const raw =
                url + timestamp + headersBase.nonce + method + headersBase['api-key']
            const signature = createHmac('sha256', secretKey)
                .update(raw.toLowerCase())
                .digest('hex')
            const headers = {
                ...headersBase,
                signature,
                time: timestamp
            }
            if (token) headers.authorization = token
            const res = await fetch(BASE + url, {
                method,
                headers,
                body: data ? JSON.stringify(data) : undefined
            })
            if (res.status === 400) throw new Error('HTTP 400')
            const json = await res.json()
            if (json.code != 200) throw new Error(`code=${json.code}`)
            return json.data
        } catch (err) {
            lastErr = err
            await sleep(1000 * (attempt + 1))
        }
    }
    throw lastErr
}

const login = await request('post', 'auth/sign-in', {
    email: account,
    password
})
token = login.token
if (!token) {
    console.error('登录失败：未拿到 token')
    process.exit(1)
}
console.log('登录成功，开始收集清单（只读，不下载图片）')

const byId = new Map() // id -> {comic, sources:Set}
const routeStats = []
const errors = []

function addDocs(docs, source) {
    for (const doc of docs || []) {
        if (!doc || !doc._id) continue
        if (!byId.has(doc._id)) byId.set(doc._id, { comic: doc, sources: new Set() })
        byId.get(doc._id).sources.add(source)
    }
}

// 分页收集一條路线：fetchPage(page) 返回 {docs, pages, total}
async function collectRoute(name, fetchPage) {
    let page = 1
    let pages = 1
    let total = 0
    let got = 0
    try {
        while (page <= pages && page <= 500) {
            const res = await fetchPage(page)
            pages = res.pages || 1
            total = res.total || 0
            got += (res.docs || []).length
            addDocs(res.docs, name)
            if (page % 20 === 0) console.log(`${name}: 第 ${page}/${pages} 页`)
            page++
            await sleep(350) // 限速，别打爆 API
        }
        routeStats.push(`${name}: 共 ${total} 部，${pages} 页，实际拿到 ${got} 条`)
        console.log(routeStats[routeStats.length - 1])
    } catch (err) {
        const msg = `${name}: 失败（第 ${page} 页，${err.message}），已拿到 ${got} 条`
        routeStats.push(msg)
        errors.push(msg)
        console.log(msg)
    }
}

// 1. 先看现在还有哪些分类（韩漫分类可能已被移除）
let categoryTitles = []
try {
    const cats = await request('get', 'categories')
    const list = cats.categories || cats || []
    categoryTitles = list.map((c) => c.title || c.name || String(c)).filter(Boolean)
    console.log(`当前分类（${categoryTitles.length}）：${categoryTitles.join('、')}`)
} catch (err) {
    errors.push(`categories: 失败（${err.message}）`)
    console.log(errors[errors.length - 1])
}

// 2. 分类路线：韩漫栏目已下线，不指望它；只查现存分类里带「韩/全彩」的，
//    以及全彩本身。分类不存在时该路线会失败并记入清单头部，不影响其他路线。
const blocks = new Set(['全彩'])
for (const t of categoryTitles) {
    if (t.includes('韩') || t.includes('全彩')) blocks.add(t)
}
for (const block of blocks) {
    await collectRoute(`分类:${block}`, async (page) => {
        const params = new URLSearchParams({ c: block, s: 'dd', page: String(page) })
        const res = await request('get', `comics?${params}`)
        return res.comics
    })
}

// 3. 标签路线
for (const tag of ['韩漫', '全彩']) {
    await collectRoute(`标签:${tag}`, async (page) => {
        const params = new URLSearchParams({ t: tag, s: 'dd', page: String(page) })
        const res = await request('get', `comics?${params}`)
        return res.comics
    })
}

// 4. 搜索路线兜底（韩漫分类已下线，这是主力覆盖面）
for (const keyword of ['韩漫', '全彩', '社团', '校园', '青梅竹马', '学姐', '学妹', '后宫']) {
    await collectRoute(`搜索:${keyword}`, async (page) => {
        const res = await request('post', `comics/advanced-search?page=${page}`, {
            keyword,
            sort: 'dd'
        })
        return res.comics
    })
}

// 输出清单
const items = [...byId.values()].sort((a, b) =>
    (a.comic.title || '').localeCompare(b.comic.title || '', 'zh')
)
const lines = []
lines.push('哔咔韩漫/全彩候选标题清单（只读收集，未下载图片）')
lines.push('说明: 哔咔韩漫栏目已下线，本清单靠全彩分类/标签+多关键词搜索多路兜底收集，尽量全但不保证100%覆盖；每条标注来源路线方便判断。')
lines.push(`生成时间: ${new Date().toISOString()}`)
lines.push(`当前分类: ${categoryTitles.join('、') || '（拉取失败）'}`)
lines.push('收集路线:')
for (const s of routeStats) lines.push(`  ${s}`)
lines.push(`去重后共 ${items.length} 部`)
lines.push('')
lines.push('格式: 标题 | 分类 | 标签 | 话数(如有) | 来源路线')
lines.push('='.repeat(60))
for (const { comic, sources } of items) {
    const eps = comic.epsCount ?? comic.totalEps ?? comic.eps ?? ''
    lines.push(
        [
            comic.title || '(无标题)',
            (comic.categories || []).join(','),
            (comic.tags || []).join(','),
            eps === '' ? '' : `${eps}话`,
            [...sources].join('+')
        ].join(' | ')
    )
}
fs.writeFileSync('korean-list.txt', lines.join('\n') + '\n', 'utf8')
console.log(`完成：去重后 ${items.length} 部，已写入 korean-list.txt`)
if (errors.length) console.log(`注意：${errors.length} 条路线有失败，详见清单头部`)
