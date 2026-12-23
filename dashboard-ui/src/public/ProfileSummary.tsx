import { ArrowRight } from 'lucide-react'
import { useResource } from '@/use-resource'
import { featureOn } from './account'
import { isProfile, PROFILE_PAGE, PROFILE_PATH, summaryNote, type Profile } from './profile'
import { useAccount } from './use-account'

/** Summary link to /home/profile (#1167): shown only while the profile interface is enabled and returns data. */
export function ProfileSummary() {
  const { me } = useAccount()
  const res = useResource<Profile>(featureOn(me, 'profile') ? PROFILE_PATH : null, { validate: isProfile })
  if (!res.data) return null
  return (
    <p aria-label="我的画像" className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-2xl border bg-card px-5 py-3.5 text-[15px]">
      <span className="font-bold">我的画像</span>
      <span className="text-muted-foreground">{summaryNote(res.data)}</span>
      <a href={PROFILE_PAGE} className="ml-auto flex min-h-11 items-center gap-1 font-bold text-link">去看看<ArrowRight className="size-3.5" /></a>
    </p>
  )
}
