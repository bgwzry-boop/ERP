import { RAW_MATERIAL_FIRST_RELEASE_ENABLED } from "../config/rawMaterialFirstRelease.js";
import { useEffect, useState } from "react";
import {
  allNavigationItems,
  desktopRequiredMobilePage,
  getDefaultNavigationPage,
  getMobileViewportPage,
  isDedicatedMobileRolePage,
  isNavigationPageVisible,
  roleBoundaryPage,
} from "./navigation.js";

const mobileViewportQuery = "(max-width: 767px)";

export function resolveOfficeWorkbenchNavigation({
  activePage,
  mobileViewport,
  permissionContext,
  signedPreviewMode = false,
  fieldPreviewAccess,
}) {
  const defaultNavigationPage = getDefaultNavigationPage(permissionContext);
  const fieldPreviewRequested = !RAW_MATERIAL_FIRST_RELEASE_ENABLED && fieldPreviewAccess?.enabled === true && activePage === "workshopMobile";
  const requestedPage = mobileViewport
    ? fieldPreviewRequested ? "workshopMobile"
      : signedPreviewMode && activePage === "todos" && isNavigationPageVisible("rawMaterials", permissionContext)
      ? "rawMaterials" : getMobileViewportPage(activePage, permissionContext)
    : activePage;
  const renderedPage = requestedPage === desktopRequiredMobilePage.key
    || (fieldPreviewRequested && requestedPage === "workshopMobile")
    || isNavigationPageVisible(requestedPage, permissionContext)
    ? requestedPage
    : defaultNavigationPage;
  const activeMeta = allNavigationItems.find((item) => item.key === renderedPage)
    ?? roleBoundaryPage;
  const roleFocusedShellPage = isDedicatedMobileRolePage(renderedPage)
    || renderedPage === roleBoundaryPage.key
    || (mobileViewport && renderedPage === "rawMaterials");

  return {
    activeMeta,
    renderedPage,
    roleFocusedShellPage,
  };
}

export function useOfficeWorkbenchNavigation({ permissionContext, signedPreviewMode = false, fieldPreviewAccess }) {
  const [activePage, setActivePage] = useState("todos");
  const [mobileViewport, setMobileViewport] = useState(() => (
    typeof window !== "undefined" && window.matchMedia(mobileViewportQuery).matches
  ));
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);

  useEffect(() => {
    if (!(!RAW_MATERIAL_FIRST_RELEASE_ENABLED && activePage === "workshopMobile" && fieldPreviewAccess?.enabled)
      && !isNavigationPageVisible(activePage, permissionContext)) {
      setActivePage(getDefaultNavigationPage(permissionContext));
    }
  }, [activePage, permissionContext, fieldPreviewAccess?.enabled]);

  useEffect(() => {
    const media = window.matchMedia(mobileViewportQuery);
    const syncViewport = () => setMobileViewport(media.matches);
    syncViewport();
    media.addEventListener("change", syncViewport);
    return () => media.removeEventListener("change", syncViewport);
  }, []);

  return {
    activePage,
    mobileViewport,
    setActivePage,
    setSidebarCollapsed,
    sidebarCollapsed,
    ...resolveOfficeWorkbenchNavigation({
      activePage,
      mobileViewport,
      permissionContext,
      signedPreviewMode,
      fieldPreviewAccess,
    }),
  };
}
