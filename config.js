// Settings for the photo app. This is the only file you need to edit.
// Nothing secret goes in here: the site is public, so no passwords or link codes.
window.PHOTO_APP_CONFIG = {
  // Name shown at the top of the app.
  appName: "TerryAnn",

  // Family photo link, built in so nobody has to paste it (Brian's choice, Dec 10).
  familyLink: "https://u.pcloud.link/publink/show?code=kZmQxDJZbGc3j6mNGV4F8eQIWjutOhvILqU8pdUuY434fRkVJquS",

  // Only needed for "Sign in to pCloud" (the account owner's way in).
  // Get it from https://docs.pcloud.com/my_apps/ after registering the app (see README).
  // Leave empty and the sign-in button stays hidden; family links still work.
  pcloudClientId: "",

  // Must match the Redirect URI you registered with pCloud, exactly.
  // Leave empty to use the address the app is opened at.
  redirectUri: "",

  // Opening photo, shown for a few seconds each time the app opens.
  // splashPhoto: a photo in the pCloud folder, by name or path, e.g. "2015-05 Mother's Day/2015-05-10 1300 Mom on the porch.jpg".
  //   (An index.json "splash" entry wins over this.) It stays private: it comes from pCloud, not the website.
  // splashImage: or a picture file put next to index.html. Note: anyone who opens the site can see that one.
  splashPhoto: "2010-09-18 0150 IMG_22632.jpg",
  splashImage: "",
  splashCaption: "",
  splashSeconds: 3,

  // Where the Android app looks for updates: the GitHub repo whose newest Release holds the APK.
  updateRepo: "AtoZ0to90to9AtoZ/moms-photos",

  // "Share this app" sends these two addresses (never the private photo link).
  siteUrl: "https://atoz0to90to9atoz.github.io/moms-photos/",

  // Owner sign-in only: which folder holds the photos, e.g. "/Mom's Photos".
  // Empty means the whole pCloud drive.
  ownerRootPath: "",

  // --- Testing only. Leave these alone. ---
  authorizeUrl: "https://my.pcloud.com/oauth2/authorize",
  apiProtocol: "https",
  contentProtocol: "https",
  apiHostOverride: "",
};
