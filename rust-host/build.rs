fn main() {
    #[cfg(windows)]
    {
        let mut res = winresource::WindowsResource::new();
        let icon_path = "../assets/icon.ico";
        if std::path::Path::new(icon_path).is_file() {
            res.set_icon(icon_path);
        }
        res.set("ProductName", "Paprika Lyrics");
        res.set("FileDescription", "Paprika Lyrics Desktop Overlay");
        res.set("OriginalFilename", "paprika-lyrics.exe");
        res.set("CompanyName", "GZomeMain");
        let _ = res.compile();
    }
}
