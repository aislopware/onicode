(() => {
  const finish = () => {
    globalThis.__oniPreviewComposition?.resolve();
    delete globalThis.__oniPreviewComposition;
  };
  document.addEventListener(
    "compositionstart",
    () => {
      finish();
      globalThis.__oniPreviewComposition = Promise.withResolvers();
    },
    true,
  );
  document.addEventListener("compositionend", finish, true);
  document.addEventListener("blur", finish, true);
})();
