// I file del client finiscono dentro l'eseguibile: se cambiano, si ricompila.
fn main() {
    println!("cargo:rerun-if-changed=../public");
}
