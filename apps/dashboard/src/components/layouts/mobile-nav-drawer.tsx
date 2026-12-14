import { type PageId, PRODUCT_NAME } from '@/app/page-registry';
import { Drawer, DrawerContent, DrawerDescription, DrawerTitle } from '@/components/ui/drawer';
import { SidebarNav } from './sidebar-nav';
import { SidebarVersion } from './sidebar-version';
import { ThemeToggle } from './theme-toggle';

/** The sidebar as a drawer on small screens, with the theme control on phones; loaded the first time it opens. */
export default function MobileNavDrawer({ open, onOpenChange, currentId, pageId }: { open: boolean; onOpenChange: (open: boolean) => void; currentId: PageId | undefined; pageId: PageId | undefined }) {
  return (
    <Drawer open={open} onOpenChange={onOpenChange}>
      <DrawerContent aria-describedby="mobile-nav-description" className="md:hidden">
        <div className="flex h-14 items-center gap-2 border-b px-4">
          <DrawerTitle className="text-sm font-semibold">{PRODUCT_NAME}</DrawerTitle>
          <DrawerDescription id="mobile-nav-description" className="sr-only">Dashboard navigation</DrawerDescription>
        </div>
        <SidebarNav currentId={currentId} pageId={pageId} onNavigate={() => onOpenChange(false)} />
        <div className="flex items-center justify-between gap-2 border-t p-2">
          <SidebarVersion onNavigate={() => onOpenChange(false)} />
          {/* The header shows the theme control from `sm` up; below that it lives here. */}
          <div className="sm:hidden"><ThemeToggle /></div>
        </div>
      </DrawerContent>
    </Drawer>
  );
}
