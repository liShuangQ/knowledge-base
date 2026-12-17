/** 顶栏（信息架构方向A）：面包屑 + 通知 + 用户菜单。主导航职责已移交侧边栏。 */
import type { MeInfo } from "@/lib/types";
import { AvatarMenu } from "./AvatarMenu";
import { Crumb } from "./Crumb";
import { NotificationBell } from "./NotificationBell";

export function Topbar({ me }: { me: MeInfo | null }) {
  return (
    <header className="topbar">
      <Crumb />
      <div className="topbar-right">
        {me ? <NotificationBell /> : null}
        {me ? <AvatarMenu me={me} /> : null}
      </div>
    </header>
  );
}
