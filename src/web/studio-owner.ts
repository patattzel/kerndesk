// Keep a single Selkies primary per account in this browser. Do not queue
// background tabs, even if the owner goes away. Only an explicit click moves it.
export function studioOwner(account: string, lost: () => void) {
  let release: (() => void) | undefined;
  let generation = 0;
  const leave = () => {
    generation++;
    release?.();
    release = undefined;
  };
  const enter = async (takeOver: boolean) => {
    leave();
    if (!navigator.locks) return true;
    const attempt = generation;
    return new Promise<boolean>((resolve, reject) => {
      void navigator.locks.request(
        "kerndesk.studio." + account,
        takeOver ? { steal: true } : { ifAvailable: true },
        lock => {
          if (!lock || generation !== attempt) return resolve(false);
          return new Promise<void>(done => {
            release = done;
            resolve(true);
          });
        },
      ).catch(error => {
        if (attempt !== generation) return;
        if (!release) return reject(error);
        // Another tab explicitly acquired this lock with steal:true.
        leave();
        lost();
      });
    });
  };
  return { enter, leave };
}
