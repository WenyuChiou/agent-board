// Whether the button a locator names has the focus. The page is drawn again when the folded lists' rows come, some 10 ms after
// it was drawn for a change (#2718), and a button found just before that is no longer on the page: it is looked up again.
export const hasFocus = async locator => {
  for (;;) {
    const answer = await locator.evaluate(node => node.isConnected ? document.activeElement === node : null)
    if (answer !== null) return answer
  }
}

export class BoardPage {
  constructor(page) {
    this.page = page
    this.main = page.getByRole('main')
  }

  async open(url) {
    await this.page.goto(url)
    // The heading is the board's icon in the top bar.
    await this.page.getByRole('heading', { name: 'Agent Board', level: 1, includeHidden: true }).waitFor({ state: 'attached' })
    await this.page.locator('#board > *').first().waitFor()
  }

  // The page is one list (#2722): `_part` names what a caller goes on to read, and only the folds are pressed.
  async openView(_part, ...shelves) {
    for (const shelf of shelves) {
      const head = this.main.locator(`button[data-shelf="${shelf}"]`)
      await head.waitFor()
      if (await head.getAttribute('aria-expanded') === 'false') await head.click()
    }
  }

  // A question or stuck task on the Needs you sheet.
  question(words) {
    return this.main.getByRole('article').filter({ hasText: words })
  }

  async openQuestion(words) {
    const card = this.question(words)
    const rail = this.page.locator('#detail-rail')
    const hasDetailPanel = await this.page.evaluate(() => window.innerWidth < 640 || window.innerWidth >= 1440)
    if (hasDetailPanel) {
      if (!(await card.evaluate(node => node.classList.contains('selected')))) {
        await card.locator('button.q-toggle').click()
      }
      await rail.waitFor({ state: 'visible' })
      return rail
    }
    const more = card.locator('button.q-toggle')
    if ((await more.getAttribute('aria-expanded')) !== 'true') await more.click()
    return card
  }

  // A task is one row; pressing it opens its details in the side rail from 1440 px up and in place below.
  task(title) {
    return this.main.locator('li.row').filter({ hasText: title })
  }

  async openTask(title) {
    const task = this.task(title)
    await task.locator('.row-btn').first().click()
    const rail = this.page.locator('#detail-rail')
    if (await rail.isVisible()) return rail
    return task
  }

  // The search at the top narrows the page to one AI's work.
  async selectAgent(agent) {
    await this.page.locator('#search').fill(agent)
  }

  // Theme choices live in the shared Settings panel.
  async chooseTheme(theme) {
    const want = theme.toLowerCase()
    const toggle = this.page.locator('[data-settings-toggle]:visible').first()
    if ((await toggle.getAttribute('data-now')) === want) return
    if (!(await this.page.locator('#settings').isVisible())) await toggle.click()
    await this.page.locator(`[data-theme-set="${want}"]:visible`).first().click()
    await this.page.waitForFunction(value => document.documentElement.getAttribute('data-theme') === value, want)
    await this.page.locator('#settings-close').click()
  }
}
