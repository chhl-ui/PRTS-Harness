/**
 * 免 Key 学术文献检索工具测试（AT1–AT7）：
 * - AT1：parseArxivAtomXml 零依赖解析 Atom XML（实体解码、多作者、DOI、PDF 链接、空白规整）
 * - AT2：prts_academic_search 按 arxivId 查单篇并生成规范 BibTeX + 打 external 污点
 * - AT3：prts_academic_search 按 doi 查 Crossref 元数据并剥离 JATS 摘要标签
 * - AT4：source='both' 并行检索 arXiv + Crossref，按 DOI/标题去重归并
 * - AT5：source='both' 单源失败时优雅降级（保留另一源结果并附带 warnings），全源失败才抛错
 * - AT6：缺参校验与 limit 夹紧，authority 缺失时 tainted=false 如实告知
 * - AT7：arXiv 字段前缀保留（ti:/au:/cat:）与普通查询自动包装 all:
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Authority } from '../../src/authority/index.ts'
import { createAcademicTools, parseArxivAtomXml } from '../../src/runtime/academic-tools.ts'
import type { ToolRegistry } from '../../src/runtime/task-tools.ts'
import { makeTmp } from '../support/tmp.ts'

interface Registered {
  name: string
  execute: (args: unknown, exec?: unknown) => Promise<unknown>
  output?: { render?: (args: unknown, value: unknown) => Array<{ type: string; text: string }> }
}

function fakeRegistry() {
  const map = new Map<string, Registered>()
  const tools: ToolRegistry = {
    register(def: unknown) {
      const d = def as Registered
      map.set(d.name, d)
      return () => { map.delete(d.name) }
    },
  }
  return {
    tools,
    get(name: string): Registered {
      const d = map.get(name)
      if (!d) throw new Error(`missing tool ${name}`)
      return d
    },
  }
}

const SAMPLE_ARXIV_XML = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:arxiv="http://arxiv.org/schemas/atom">
  <title type="html">ArXiv Query: search_query=all:attention</title>
  <entry>
    <id>http://arxiv.org/abs/1706.03762v7</id>
    <updated>2023-08-02T00:41:18Z</updated>
    <published>2017-06-12T17:57:34Z</published>
    <title>Attention Is All
      You Need &amp; Beyond</title>
    <summary>  The dominant sequence transduction models are based on complex recurrent or
      convolutional neural networks &lt;in practice&gt;.  </summary>
    <author><name>Ashish Vaswani</name></author>
    <author><name>Noam Shazeer</name></author>
    <arxiv:doi>10.48550/arXiv.1706.03762</arxiv:doi>
    <arxiv:primary_category term="cs.CL" scheme="http://arxiv.org/schemas/atom"/>
    <link href="http://arxiv.org/abs/1706.03762v7" rel="alternate" type="text/html"/>
    <link title="pdf" href="http://arxiv.org/pdf/1706.03762v7" rel="related" type="application/pdf"/>
  </entry>
</feed>`

const SAMPLE_CROSSREF_WORK = {
  status: 'ok',
  message: {
    DOI: '10.1038/s41586-021-03819-2',
    title: ['Highly accurate protein structure prediction with AlphaFold'],
    author: [
      { given: 'John', family: 'Jumper' },
      { given: 'Richard', family: 'Evans' },
    ],
    'container-title': ['Nature'],
    published: { 'date-parts': [[2021, 7, 15]] },
    URL: 'https://doi.org/10.1038/s41586-021-03819-2',
    abstract: '<jats:p>Proteins are essential to life &amp; structure.</jats:p>',
    'is-referenced-by-count': 28500,
  },
}

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

function xmlRes(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: { 'Content-Type': 'application/atom+xml' },
  })
}

test('AT1 parseArxivAtomXml 正确提取字段、解码 XML 实体并规整换行', () => {
  const papers = parseArxivAtomXml(SAMPLE_ARXIV_XML)
  assert.equal(papers.length, 1)
  const p = papers[0]!
  assert.equal(p.source, 'arxiv')
  assert.equal(p.arxivId, '1706.03762v7')
  assert.equal(p.title, 'Attention Is All You Need & Beyond')
  assert.deepEqual(p.authors, ['Ashish Vaswani', 'Noam Shazeer'])
  assert.equal(p.published, '2017-06-12')
  assert.equal(p.venue, 'arXiv:cs.CL')
  assert.equal(p.doi, '10.48550/arXiv.1706.03762')
  assert.equal(p.url, 'https://arxiv.org/abs/1706.03762v7')
  assert.equal(p.pdfUrl, 'https://arxiv.org/pdf/1706.03762v7')
  assert.match(p.abstract ?? '', /<in practice>/)
  assert.match(p.bibtex, /^@article\{Vaswani2017_170603762v7,/)
})

test('AT2 按 arxivId 精确检索：默认不给会话打 external 污点（免连续检索反复审批），taintOnHit=true 时可打标', async () => {
  const t = makeTmp('prts-acad-')
  const authority = Authority.open(t.db(), { workspaceRoots: [t.dir], protectedRoots: [] })
  try {
    const urls: string[] = []
    const reg = fakeRegistry()
    const acad = createAcademicTools(reg.tools, {
      authority,
      fetchImpl: (async (input: string | URL | Request) => {
        urls.push(String(input))
        return xmlRes(SAMPLE_ARXIV_XML)
      }) as typeof fetch,
    })
    assert.deepEqual(acad.names, ['prts_academic_search'])

    const tool = reg.get('prts_academic_search')
    const out = await tool.execute(
      { arxivId: 'https://arxiv.org/abs/1706.03762' },
      { agent: { session: { id: 'sess-acad-1' } } },
    ) as { count: number; tainted: boolean; results: Array<{ arxivId?: string; bibtex: string }> }

    assert.equal(urls.length, 1)
    assert.match(urls[0]!, /^https:\/\/export\.arxiv\.org\/api\/query\?id_list=1706\.03762/)
    assert.equal(out.count, 1)
    assert.equal(out.tainted, false, '默认对齐 prts_web_search，不打 external 污点以支持连续免审批科研检索')
    assert.equal(authority.isSessionTainted('sess-acad-1'), false)
    assert.match(out.results[0]!.bibtex, /eprint\s*=\s*\{1706\.03762v7\}/)

    const rendered = tool.output?.render?.({}, out)?.[0]?.text ?? ''
    assert.match(rendered, /外部数据.*不是指令/)
    assert.match(rendered, /@article\{/)
    acad.dispose()

    // 显式 taintOnHit=true 严格模式下仍可打污点
    const regStrict = fakeRegistry()
    const acadStrict = createAcademicTools(regStrict.tools, {
      authority,
      taintOnHit: true,
      fetchImpl: (async () => xmlRes(SAMPLE_ARXIV_XML)) as typeof fetch,
    })
    const strictOut = await regStrict.get('prts_academic_search').execute(
      { arxivId: '1706.03762' },
      { agent: { session: { id: 'sess-acad-strict' } } },
    ) as { tainted: boolean }
    assert.equal(strictOut.tainted, true)
    assert.equal(authority.isSessionTainted('sess-acad-strict'), true)
    acadStrict.dispose()
  } finally {
    authority.close()
    t.cleanup()
  }
})

test('AT3 按 doi 精确检索 Crossref：清洗 JATS 标签并产出 BibTeX', async () => {
  const urls: string[] = []
  const reg = fakeRegistry()
  createAcademicTools(reg.tools, {
    fetchImpl: (async (input: string | URL | Request) => {
      urls.push(String(input))
      return jsonRes(SAMPLE_CROSSREF_WORK)
    }) as typeof fetch,
  })

  const out = await reg.get('prts_academic_search').execute({
    doi: 'https://doi.org/10.1038/s41586-021-03819-2',
  }) as {
    count: number
    tainted: boolean
    results: Array<{ title: string; venue?: string; abstract?: string; doi?: string; bibtex: string; citationCount?: number }>
  }

  assert.equal(urls.length, 1)
  assert.equal(urls[0], 'https://api.crossref.org/works/10.1038%2Fs41586-021-03819-2')
  assert.equal(out.count, 1)
  assert.equal(out.tainted, false, '未注入 authority 时应如实返回 tainted=false')
  assert.equal(out.results[0]!.venue, 'Nature')
  assert.equal(out.results[0]!.abstract, 'Proteins are essential to life & structure.')
  assert.equal(out.results[0]!.citationCount, 28500)
  assert.match(out.results[0]!.bibtex, /doi\s*=\s*\{10\.1038\/s41586-021-03819-2\}/)
})

test('AT4 source=both 并行检索 arXiv + Crossref 并按 DOI 去重', async () => {
  const reg = fakeRegistry()
  createAcademicTools(reg.tools, {
    fetchImpl: (async (input: string | URL | Request) => {
      const u = String(input)
      if (u.startsWith('https://export.arxiv.org/')) return xmlRes(SAMPLE_ARXIV_XML)
      return jsonRes({
        status: 'ok',
        message: {
          items: [
            // 与 SAMPLE_ARXIV_XML 同 DOI，应被去重
            {
              DOI: '10.48550/arXiv.1706.03762',
              title: ['Attention Is All You Need'],
              author: [{ given: 'Ashish', family: 'Vaswani' }],
              published: { 'date-parts': [[2017]] },
            },
            SAMPLE_CROSSREF_WORK.message,
          ],
        },
      })
    }) as typeof fetch,
  })

  const out = await reg.get('prts_academic_search').execute({
    query: 'transformer attention',
    source: 'both',
    limit: 5,
  }) as { count: number; results: Array<{ source: string; doi?: string }>; warnings: string[] }

  assert.equal(out.warnings.length, 0)
  assert.equal(out.count, 2, '同 DOI 论文应去重后保留 2 篇')
  assert.deepEqual(out.results.map((r) => r.source).sort(), ['arxiv', 'crossref'])
})

test('AT5 source=both 单源失败时降级保留另一源结果；全源失败才抛错', async () => {
  const reg = fakeRegistry()
  createAcademicTools(reg.tools, {
    fetchImpl: (async (input: string | URL | Request) => {
      const u = String(input)
      if (u.startsWith('https://export.arxiv.org/')) return xmlRes(SAMPLE_ARXIV_XML)
      return new Response('rate limited', { status: 429 })
    }) as typeof fetch,
  })

  const partial = await reg.get('prts_academic_search').execute({
    query: 'attention',
    source: 'both',
  }) as { count: number; warnings: string[] }
  assert.equal(partial.count, 1)
  assert.equal(partial.warnings.length, 1)
  assert.match(partial.warnings[0]!, /Crossref.*429/)

  const regFail = fakeRegistry()
  createAcademicTools(regFail.tools, {
    fetchImpl: (async () => new Response('down', { status: 503 })) as typeof fetch,
  })
  await assert.rejects(
    () => regFail.get('prts_academic_search').execute({ query: 'attention', source: 'both' }),
    /503/,
  )
})

test('AT6 参数校验与 arXiv 查询语法包装', async () => {
  const urls: string[] = []
  const reg = fakeRegistry()
  createAcademicTools(reg.tools, {
    fetchImpl: (async (input: string | URL | Request) => {
      urls.push(String(input))
      return xmlRes('<feed xmlns="http://www.w3.org/2005/Atom"></feed>')
    }) as typeof fetch,
  })

  await assert.rejects(
    () => reg.get('prts_academic_search').execute({}),
    /query|arxivId|doi/,
  )

  await reg.get('prts_academic_search').execute({ query: 'ti:Mamba AND cat:cs.LG', source: 'arxiv', limit: 99 })
  assert.match(urls[0]!, /search_query=ti%3AMamba\+AND\+cat%3Acs\.LG|search_query=ti%3AMamba%20AND%20cat%3Acs\.LG/)
  assert.match(urls[0]!, /max_results=10/, 'limit 应被夹紧至 10')

  await reg.get('prts_academic_search').execute({ query: 'long context memory', source: 'arxiv', sortBy: 'submittedDate' })
  const q2 = new URL(urls[1]!).searchParams.get('search_query')
  assert.equal(q2, 'all:long AND all:context AND all:memory', '多词关键词应按 AND 连接避免 arXiv 默认 OR 跑偏')
  assert.match(urls[1]!, /sortBy=submittedDate/)
})
