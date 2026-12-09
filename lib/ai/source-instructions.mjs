export function sourceInstructions(context) {
  if (context.subjects?.some(subject => subject.sourceScope === 'notebook')) {
    return '\n\nChỉ dùng tài liệu gắn với sổ trong knowledge.notes. Phiếu, phần đọc, tình huống, ví dụ, câu hỏi, đáp án và lời giải đều phải dựa trên nội dung đó. Không dùng kiến thức ngoài, không thêm tình tiết tự soạn và không suy rộng từ tóm tắt. Mỗi bài phải chọn ít nhất một nguồn đã mở. Nếu tài liệu không đủ, giữ bài trống và ghi lý do. Bài đọc cần nguồn đã mở toàn văn hoặc một phần.';
  }
  return '\n\nCó thể bổ sung kiến thức và bài tập tự soạn. Ghi rõ “Ví dụ tự soạn” cạnh mỗi ví dụ do mình viết. Ví dụ tự soạn không có trích dẫn. Chỉ ghi nguồn Hub đã mở, theo đúng phạm vi đọc; không tự điền tên, URL, ngày hoặc phạm vi đọc của nguồn chính thức.';
}
