import { Link } from 'react-router'
import seoContent from '../../data/seoContent.json'
import { useAuth } from '../../hooks/useAuth'

/**
 * Public product overview, feature highlights, and FAQ rendered below the
 * home search workspace for anonymous visitors (including search crawlers).
 * Signed-in users keep the focused workspace unchanged.
 */
export function HomeProductGuide() {
  const { user, loading, likelySignedIn } = useAuth()
  if (user || (loading && likelySignedIn)) return null

  const { homeGuide, site } = seoContent

  return (
    <section className="home-product-guide" aria-labelledby="home-guide-title">
      <div className="home-guide-intro">
        <p className="home-guide-eyebrow">{homeGuide.eyebrow}</p>
        <h2 id="home-guide-title">{homeGuide.title}</h2>
        <p>{homeGuide.lead}</p>
      </div>

      <div className="home-guide-block">
        <h3>{homeGuide.featuresTitle}</h3>
        <ul className="home-guide-features">
          {homeGuide.features.map((feature) => (
            <li key={feature.title} className="home-guide-feature">
              <h4>{feature.title}</h4>
              <p>{feature.body}</p>
            </li>
          ))}
        </ul>
      </div>

      <div className="home-guide-block">
        <h3>{homeGuide.faqTitle}</h3>
        <dl className="home-guide-faq">
          {homeGuide.faqs.map((item) => (
            <div key={item.q} className="home-guide-faq-item">
              <dt>{item.q}</dt>
              <dd>{item.a}</dd>
            </div>
          ))}
        </dl>
      </div>

      <nav className="home-guide-links" aria-label="延伸链接">
        <Link to="/marketplace">浏览共享单词本广场</Link>
        <Link to="/wordbook">打开我的单词本</Link>
        <Link to="/sources">词典来源与许可</Link>
        <Link to="/privacy">隐私与数据说明</Link>
        <a href={site.authorProjectUrl} target="_blank" rel="noreferrer">
          项目设计说明（{site.authorName}）
        </a>
        <a href={site.repo} target="_blank" rel="noreferrer">
          GitHub 开源仓库
        </a>
      </nav>
    </section>
  )
}
