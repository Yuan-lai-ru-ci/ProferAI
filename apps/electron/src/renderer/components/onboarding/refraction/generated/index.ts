// 由 bun run bake:onboarding 生成。请修改设计源，不要手工编辑。
import light_weekly_paper from './light_weekly_paper.webp'
import light_weekly_sleeve from './light_weekly_sleeve.webp'
import light_weekly_glass from './light_weekly_glass.webp'
import light_weekly_glass_still from './light_weekly_glass_still.webp'
import light_reminder_paper from './light_reminder_paper.webp'
import light_reminder_sleeve from './light_reminder_sleeve.webp'
import light_reminder_glass from './light_reminder_glass.webp'
import light_reminder_glass_still from './light_reminder_glass_still.webp'
import light_notes_paper from './light_notes_paper.webp'
import light_notes_sleeve from './light_notes_sleeve.webp'
import light_notes_glass from './light_notes_glass.webp'
import light_notes_glass_still from './light_notes_glass_still.webp'
import light_email_paper from './light_email_paper.webp'
import light_email_sleeve from './light_email_sleeve.webp'
import light_email_glass from './light_email_glass.webp'
import light_email_glass_still from './light_email_glass_still.webp'
import dark_weekly_paper from './dark_weekly_paper.webp'
import dark_weekly_sleeve from './dark_weekly_sleeve.webp'
import dark_weekly_glass from './dark_weekly_glass.webp'
import dark_weekly_glass_still from './dark_weekly_glass_still.webp'
import dark_reminder_paper from './dark_reminder_paper.webp'
import dark_reminder_sleeve from './dark_reminder_sleeve.webp'
import dark_reminder_glass from './dark_reminder_glass.webp'
import dark_reminder_glass_still from './dark_reminder_glass_still.webp'
import dark_notes_paper from './dark_notes_paper.webp'
import dark_notes_sleeve from './dark_notes_sleeve.webp'
import dark_notes_glass from './dark_notes_glass.webp'
import dark_notes_glass_still from './dark_notes_glass_still.webp'
import dark_email_paper from './dark_email_paper.webp'
import dark_email_sleeve from './dark_email_sleeve.webp'
import dark_email_glass from './dark_email_glass.webp'
import dark_email_glass_still from './dark_email_glass_still.webp'

export const materials = {
  light_weekly: { paper: light_weekly_paper, sleeve: light_weekly_sleeve, glass: light_weekly_glass, glassStill: light_weekly_glass_still },
  light_reminder: { paper: light_reminder_paper, sleeve: light_reminder_sleeve, glass: light_reminder_glass, glassStill: light_reminder_glass_still },
  light_notes: { paper: light_notes_paper, sleeve: light_notes_sleeve, glass: light_notes_glass, glassStill: light_notes_glass_still },
  light_email: { paper: light_email_paper, sleeve: light_email_sleeve, glass: light_email_glass, glassStill: light_email_glass_still },
  dark_weekly: { paper: dark_weekly_paper, sleeve: dark_weekly_sleeve, glass: dark_weekly_glass, glassStill: dark_weekly_glass_still },
  dark_reminder: { paper: dark_reminder_paper, sleeve: dark_reminder_sleeve, glass: dark_reminder_glass, glassStill: dark_reminder_glass_still },
  dark_notes: { paper: dark_notes_paper, sleeve: dark_notes_sleeve, glass: dark_notes_glass, glassStill: dark_notes_glass_still },
  dark_email: { paper: dark_email_paper, sleeve: dark_email_sleeve, glass: dark_email_glass, glassStill: dark_email_glass_still },
} as const
